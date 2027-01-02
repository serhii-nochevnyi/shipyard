'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createClaudeRuntimeHost, probeClaudeRuntime } = require('./claude-runtime-host.cjs');
const { registerClaudeWorkflowHost } = require('./claude-workflow-host.cjs');
const { claudeRepairFeedback } = require('./repair-work-context.cjs');
const { loadClaudeReferenceContent } = require('./claude-reference-content.cjs');
const { finalizeDeliveryCommit, scopedTree } = require('./delivery-commit-finalizer.cjs');
const { cleanWorkingTree } = require('./comment-policy.cjs');
const { statusIgnoringScratch } = require('./conveyor-scratch.cjs');
const commitSigner = require('./commit-signer.cjs');
const { verifyPlan, retryableFailure, failureContext, scheduleRetry: scheduleVerificationRetry,
  failureReason: verificationFailureReason, grantIdentity, failureExcerpt, planCommands, admit, refuseNearMiss,
  delimitedOutput } = require('./host-verification.cjs');
const { loadConfig, repoValue, resolveDispatch } = require('./pipeline-config.cjs');
const { resolveExecutorSandbox, resolveSandboxGrant, ticketRepoSlug } = require('./executor-sandbox.cjs');
const { isDurableRecorder, consumeEpicAdmission, withEpicAdmission, epicNativeSpawn, nativeTarget } = require('./dispatch-boundary.cjs');
const { createRunController, renewVerifiedLease } = require('./run-controller.cjs');
const { createRunScope } = require('./run-scope.cjs');
const roleArtifact = require('./role-artifact.cjs');
const { resolveBaseRef, resolveGraphDir, declaredFiles } = require('./graph-dir.cjs');
const { liveTicketBase, rootTicketBase } = require('./ticket-base.cjs');
const { recordInflight, refreshInflight, clearInflight } = require('./dispatch-record.cjs');
const { hintForError } = require('./refusal-hints.cjs');
const { preflight, emitPreflight } = require('./runtime-context.cjs');
const { sealResearch, verifySealedLine } = require('./planning-result-sealer.cjs');
const { acceptedRepositoryValues } = require('./architecture-target.cjs');
const { assertCanonicalGraph, deliverPlan } = require('./plan-delivery.cjs');

const WORKFLOWS = Object.freeze(['executors', 'fix-round', 'drift-gate', 'investigation-research']);
const REQUEST_SCHEMA = 'shipyard.claude-delivery-request.v1';
const REQUEST_MAX_BYTES = 1024 * 1024;
const REVIEW_FEEDBACK_MAX_BYTES = 1536 * 1024;
const REVIEW_DISPOSITIONS_MAX_BYTES = 65536;
const HOST_LIST_MAX_BYTES = 16 * 1024;

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function reject(message) {
  const error = new Error(`claude-delivery-host: ${message}`);
  error.code = 'INVALID_HOST';
  throw error;
}

function commitVerificationMatches(finalized, digest) {
  if (!digest) return finalized;
  if (!object(finalized) || finalized.verificationEvidenceDigest !== digest) {
    reject('trusted finalizer did not bind the sealed verification evidence to its signed commit');
  }
  return finalized;
}

function retryableVerificationFailure(result) {
  const failure = Array.isArray(result) ? result.find((entry) => entry?.status === 'verification_failed') : null;
  return retryableFailure(failure) ? failure : null;
}

function claudeEpicAdmission(options, scope, workflow, args) {
  const entry = workflow === 'executors' ? args.tickets?.[0] : workflow === 'fix-round' ? args.prs?.[0] : null;
  if (!entry) return null;
  const role = workflow === 'executors' ? 'executor' : entry.needsCiFix ? 'ci-fix' : 'review-fix';
  return consumeEpicAdmission({ ...scope, graphDir: options.graphDir, runtime: 'claude', role,
    plan: entry.planSha256, duty: scope.run_id?.startsWith('duty-') ? scope.run_id
      : (options.env || process.env).SHIPYARD_EPIC_DUTY }, options);
}

function repairEffect(options, repair, stage, head, fn) {
  const epic = options.epicAdmission;
  if (epic) return epic.mutateRepair(stage, head, fn);
  if (nativeTarget({ worktree: repair.worktree, ticket: repair.ticket, graphDir: options.graphDir
      || process.env.SHIPYARD_GRAPH_DIR }).status !== 'legacy') {
    reject('the live repair target now requires its epic duty');
  }
  return fn();
}

const verificationFailureContext = (failure) => failureContext(failure, reject);

function parallel(jobs) {
  if (!Array.isArray(jobs) || jobs.length > 32 || jobs.some((job) => typeof job !== 'function')) {
    reject('parallel jobs must be a bounded array of functions');
  }
  return Promise.all(jobs.map((job) => job()));
}

function prepareArgs(name, args, reviewFeedback, scope) {
  if (name === 'executors') {
    return {
      ...args,
      deliveryRulesHint: args.deliveryRulesHint
        || 'Work only within files_modified. The trusted host stages and signs the commit after verification.',
      hostFinalizesCommit: true,
    };
  }
  if (name === 'investigation-research') {
    const { referencePath, ...rest } = args;
    if (referencePath === undefined) reject('investigation reference is required');
    if (Object.hasOwn(rest, 'runTicket')) reject('investigation run ticket is host-owned');
    return { ...rest, runTicket: scope.ticket,
      referenceContent: loadClaudeReferenceContent(referencePath) };
  }
  if (name === 'drift-gate') {
    const { driftRefPath, recordCmd, ...rest } = args;
    if (driftRefPath === undefined) reject('drift reference is required');
    return { ...rest, driftRefContent: loadClaudeReferenceContent(driftRefPath), hostRecordDrift: recordCmd !== undefined };
  }
  if (name === 'fix-round') {
    const forbidden = [
      'ciFixRefPath', 'reviewFixRefPath', 'reinitScript',
      'ciFixRefContent', 'reviewFixRefContent', 'reviewFeedback', 'hostFinalizesCommit',
    ];
    if (forbidden.some((key) => Object.hasOwn(args, key))) {
      reject('repair references, feedback, and finalization mode are host-owned');
    }
    return {
      ...args,
      ciFixRefContent: loadClaudeReferenceContent('ci-fix'),
      reviewFixRefContent: loadClaudeReferenceContent('review-fix'),
      reviewFeedback: claudeRepairFeedback(reviewFeedback),
      hostFinalizesCommit: true,
    };
  }
  return args;
}

function assertScopedWork(name, args, scope) {
  if (!object(scope) || typeof scope.run_id !== 'string' || !scope.run_id.trim()
      || typeof scope.ticket !== 'string' || !scope.ticket.trim()
      || typeof scope.worktree !== 'string' || !scope.worktree.trim()) {
    reject('runtime scope requires run_id, ticket, and worktree');
  }
  const entries = name === 'executors' || name === 'drift-gate' ? args.tickets
    : name === 'fix-round' ? args.prs : null;
  if (Array.isArray(entries)) {
    if (entries.length > 1) reject('one scoped runtime host may launch only one ticket or PR');
    if (entries.some((entry) => object(entry) && Object.hasOwn(entry, 'commentFindings'))) {
      reject('commentFindings is host-owned');
    }
    for (const entry of entries) {
      if (!object(entry) || entry.id !== scope.ticket
          || path.resolve(entry.worktreePath || '') !== path.resolve(scope.worktree || '')) {
        reject('workflow entry contradicts the runtime ticket or worktree scope');
      }
    }
  }
  if (name === 'investigation-research'
      && path.resolve(args.worktreePath || '') !== path.resolve(scope.worktree || '')) {
    reject('investigation contradicts the runtime ticket or worktree scope');
  }
}

function signingFreeEnvironment() {
  return Object.fromEntries([
    'GNUPGHOME', 'GPG_AGENT_INFO', 'GPG_TTY', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID',
  ].map((name) => [name, undefined]));
}

function storagePath(options) {
  const scope = options.scope;
  if (!object(scope) || typeof scope.run_id !== 'string' || !scope.run_id.trim()
      || typeof scope.worktree !== 'string' || !scope.worktree.trim()) {
    reject('scope requires run_id and worktree');
  }
  const identity = crypto.createHash('sha256').update(`${scope.run_id}\0${path.resolve(scope.worktree)}`).digest('hex');
  return path.join(options.storageRoot || path.join(os.homedir(), '.local', 'state', 'shipyard', 'claude'), identity);
}

function storageDirectory(options) {
  const storage = storagePath(options);
  fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  return storage;
}

// @contract: an excerpt that cannot be built is omitted and never blocks the repair.
function failedOutputExcerpt(options, evidenceDigest) {
  try { return failureExcerpt(storageDirectory(options), evidenceDigest); } catch { return null; }
}

function boundaryStoreFor(scope, options = {}) {
  if (options.recorder) return options.recorder.storeDir ? path.resolve(options.recorder.storeDir) : null;
  return path.resolve(options.recorderDir || path.join(storagePath({ ...options, scope }), 'receipts'));
}

function runtimeOptions(options) {
  const storage = storageDirectory(options);
  const scrub = signingFreeEnvironment();
  const env = { ...(options.env || {}), ...scrub };
  const probe = options.probe || probeClaudeRuntime({ env: { ...process.env, ...env } });
  const recorderDir = boundaryStoreFor(options.scope, options);
  return {
    ...options,
    env,
    spawn: epicNativeSpawn('claude', options.spawn),
    probe,
    recorderDir,
    transcriptDir: options.transcriptDir || path.join(storage, 'transcripts'),
    sandboxExtensions: options.sandboxExtensions !== undefined ? options.sandboxExtensions
      : executorSandboxExtensions(options, [storage, recorderDir]),
  };
}

function executorSandboxExtensions(options, hostPaths) {
  const worktree = options.scope && options.scope.worktree;
  if (!worktree) return undefined;
  let project;
  try { project = path.resolve(graphDirectory(options, worktree), '..', '..'); }
  catch { return undefined; }
  const config = loadConfig(project);
  try {
    return resolveExecutorSandbox(config.config ? config.config.executor_sandbox : config.executor_sandbox, {
      worktree, protectedPaths: hostProtectedPaths(hostPaths),
    });
  } catch (error) {
    reject(error.message.replace(/^executor-sandbox: /, ''));
  }
}

function hostProtectedPaths(hostPaths) {
  return [...hostPaths.filter(Boolean),
    require('./role-artifact.cjs').archiveAuthorityNamespace(true),
    require('./phase-code-review.cjs').publicationsRoot()];
}

function sandboxGrant(options, scope, ticket, layer) {
  const { worktree } = ticket;
  const config = loadConfig(path.resolve(graphDirectory(options, worktree), '..', '..'));
  const warn = options.warn || ((message) => (options.stderr || process.stderr).write(`${message}\n`));
  for (const message of config.warnings) {
    if (message.includes('delivery_pipeline.sandbox_grants')) warn(message);
  }
  try {
    return resolveSandboxGrant(config, {
      repo: ticketRepoSlug(ticket, worktree), layer, readOnly: false,
      platform: options.platform || process.platform, warn, home: options.home, worktree,
      protectedPaths: hostProtectedPaths([storagePath({ ...options, scope }), boundaryStoreFor(scope, options)]),
    });
  } catch (error) {
    return reject(error.message.replace(/^executor-sandbox: /, ''));
  }
}

// @security: the verifier grant is pinned before launch; verification applies this object and refuses any change.
function pinVerificationGrant(options, scope, ticket) {
  const report = options.warn || ((message) => (options.stderr || process.stderr).write(`${message}\n`));
  // @contract: the launch resolve of the same dispatch reports dropped entries, so the pin does not repeat them.
  const warn = (message) => { if (!message.includes('delivery_pipeline.sandbox_grants')) report(message); };
  const verificationGrant = sandboxGrant({ ...options, warn }, scope, ticket, 'verifier');
  return verificationGrant ? Object.freeze({ ...ticket, verificationGrant }) : ticket;
}

function withoutSandboxGrant(launchOptions) {
  if (!object(launchOptions) || !Object.hasOwn(launchOptions, 'sandboxGrant')) return launchOptions;
  const { sandboxGrant: _supplied, ...rest } = launchOptions;
  return rest;
}

function git(worktree, args) {
  try {
    return execFileSync('git', ['-C', worktree, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
    }).trim();
  } catch (error) {
    reject(`Git preflight failed: ${String(error.stderr || error.message).trim()}`);
  }
}

function graphDirectory(options, worktree) {
  const source = options.graphDir ? 'flag' : process.env.SHIPYARD_GRAPH_DIR ? 'env' : 'default';
  const directory = path.resolve(options.graphDir || process.env.SHIPYARD_GRAPH_DIR
    || require('./graph-dir.cjs').resolveGraphDir().dir);
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch {
    reject('canonical graph directory is unavailable');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    reject('canonical graph directory must be a real directory');
  }
  const resolved = fs.realpathSync(directory);
  try {
    assertCanonicalGraph({ graphDir: resolved, worktree, source });
  } catch (error) {
    reject(error.message.replace(/^plan-delivery: /, ''));
  }
  return resolved;
}

function readGraphFile(options, name, worktree) {
  const file = path.join(graphDirectory(options, worktree), name);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    reject(`canonical ${name} is unavailable`);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) {
    reject(`canonical ${name} must be a bounded regular file`);
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    reject(`canonical ${name} is invalid JSON`);
  }
}

function signingFingerprint(worktree) {
  try {
    return commitSigner.signerFingerprint(worktree);
  } catch (error) {
    if (error instanceof commitSigner.SignerError) reject(error.message);
    throw error;
  }
}

function verifiedSignature(worktree, commit) {
  try {
    return commitSigner.verifyCommitSignature(worktree, commit);
  } catch (error) {
    if (error instanceof commitSigner.SignerError) reject(`Git preflight failed: ${error.message}`);
    throw error;
  }
}

function graphTicket(options, ticket, worktree) {
  const graph = readGraphFile(options, 'tickets.json', worktree);
  const row = graph && graph.tickets && graph.tickets[ticket];
  if (!object(row) || !Array.isArray(row.files) || !row.files.length
      || typeof row.branch !== 'string' || typeof row.pr_base !== 'string') {
    reject(`ticket ${ticket} has no complete canonical graph entry`);
  }
  if (git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']) !== row.branch) {
    reject('ticket worktree branch differs from the canonical graph');
  }
  if (git(worktree, ['rev-parse', '--show-toplevel']) !== worktree) {
    reject('ticket worktree must be the repository root');
  }
  return row;
}

function ticketScope(options, row, ticket, worktree) {
  const dir = graphDirectory(options, worktree);
  try { return declaredFiles(row, ticket, dir); }
  catch (error) { return reject(`cannot read the ticket scope: ${error.message}`); }
}

function canonicalPlan(options, row, entry) {
  const expected = path.resolve(graphDirectory(options, entry && entry.worktreePath), '..', '..', row.plan || '');
  if (typeof row.plan !== 'string' || !row.plan.trim()
      || typeof entry.planPath !== 'string' || !fs.existsSync(entry.planPath)
      || fs.realpathSync(entry.planPath) !== expected) {
    reject('workflow plan differs from the canonical graph');
  }
}

function canonicalBase(worktree, value, expected) {
  const resolved = resolveBaseRef(worktree, expected);
  if (value !== expected && value !== resolved) reject('workflow base differs from the canonical graph');
  return resolved;
}

// @contract: a merged primary parent's destination, or its proven retired epic's target, is the base; else pr_base.
function canonicalTicketBase(options, ticket, row, worktree) {
  if (!row.primary_parent) {
    if (!fs.existsSync(path.join(graphDirectory(options, worktree), 'delivery-state.json'))) return row.pr_base;
    const board = readGraphFile(options, 'delivery-state.json', worktree);
    return rootTicketBase(row, object(board) ? board[ticket] : null);
  }
  const state = readGraphFile(options, 'delivery-state.json', worktree);
  const parent = state && state[row.primary_parent];
  const renamed = object(parent) && parent.status === 'pr-open' && parent.pr_branch && parent.pr_branch !== parent.branch;
  if (!object(parent) || parent.branch !== row.pr_base || parent.status !== 'merged' && !renamed) return row.pr_base;
  return liveTicketBase({ ticket, requestedBase: row.pr_base, graph: readGraphFile(options, 'tickets.json', worktree),
    state, graphDir: graphDirectory(options, worktree), worktree });
}

function boardTicket(options, entry, row, worktree) {
  const state = readGraphFile(options, 'delivery-state.json', worktree);
  const board = state && state[entry.id];
  if (!object(board) || !Number.isInteger(board.pr) || board.pr !== entry.pr
      || board.branch !== row.branch || typeof board.base !== 'string' || !board.base.trim()) {
    reject('repair PR differs from the canonical delivery board');
  }
  return board;
}

function repairPreflight(options, entry) {
  const worktree = fs.realpathSync(entry.worktreePath);
  const row = graphTicket(options, entry.id, worktree);
  canonicalPlan(options, row, entry);
  const board = boardTicket(options, entry, row, worktree);
  const member = options.epicAdmission?.checked;
  const branch = member?.head || row.branch;
  if (entry.branch !== branch || (member && (member.pr !== entry.pr
      || git(worktree, ['rev-parse', 'HEAD']) !== member.head_oid))) {
    reject('repair branch or head differs from its current open PR duty');
  }
  const base = member?.base || board.base;
  const baseRef = canonicalBase(worktree, entry.base || entry.prBase, base);
  const verification = verificationInput(options, worktree, row);
  const scope = ticketScope(options, row, entry.id, worktree);
  return Object.freeze({
    ticket: entry.id,
    pr: entry.pr,
    worktree,
    branch,
    base,
    baseRef,
    expectedBase: git(worktree, ['rev-parse', '--verify', `${baseRef}^{commit}`]),
    expectedHead: git(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']),
    files_modified: scope,
    caseOnlyRenames: require('./delivery-commit-finalizer.cjs').caseOnlyRenamesFromPlan(verification.planText, scope),
    repo: member?.slug || row.repo || null,
    ...verification,
    needsReviewFix: entry.needsReviewFix === true,
    planDelivery: deliverPlan({ graphDir: graphDirectory(options, worktree), row, worktree }),
  });
}

function reconcileRepairBase(options, entry, repair) {
  const outcome = typeof options.reconcileBase === 'function'
    ? options.reconcileBase(repair) : reconcileBaseWithScript(options, repair);
  if (outcome && typeof outcome.then === 'function') {
    reject('trusted base reconciliation must finish before dispatch');
  }
  const epic = options.epicAdmission;
  const refreshed = epic ? { ...repair, expectedHead: git(repair.worktree, ['rev-parse', 'HEAD']) }
    : repairPreflight(options, entry);
  if (epic && (outcome.effect !== epic.link.attempt || outcome.head !== refreshed.expectedHead)) {
    reject('base reconciliation does not bind the current duty and resulting head');
  }
  if (git(refreshed.worktree, ['merge-base', refreshed.expectedBase, refreshed.expectedHead])
      !== refreshed.expectedBase) {
    reject('trusted base reconciliation did not incorporate the canonical base');
  }
  if (refreshed.expectedHead !== repair.expectedHead) {
    const signature = verifiedSignature(refreshed.worktree, refreshed.expectedHead);
    if (!['G', 'U'].includes(signature.code) || signature.signer !== signingFingerprint(refreshed.worktree)) {
      reject('base reconciliation commit is not signed by the trusted host');
    }
  }
  return refreshed;
}

function hostCommand(options, executable, args, settings) {
  return (options.execHostCommand || execFileSync)(executable, args, settings);
}

function reconcileBaseWithScript(options, repair) {
  if (hasRepairChanges(repair.worktree)) reject('repair worktree must be clean before base reconciliation');
  const epic = options.epicAdmission;
  if (epic) epic.inspect();
  const script = path.join(__dirname, 'base-merge.cjs');
  let output;
  try {
    output = hostCommand(options, process.execPath, [script, repair.ticket,
      '--worktree', repair.worktree, '--base', repair.base, '--graph', graphDirectory(options, repair.worktree),
      ...(epic ? ['--duty', epic.link.attempt] : []), '--stage', 'merge', '--json'], {
      cwd: repair.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000, maxBuffer: 65536,
      env: { ...process.env, ...epic?.env, ...commitSigner.forcedSigningConfig(process.env) },
    });
  } catch (error) {
    reject(`trusted base reconciliation failed: ${String(error.stdout || error.stderr || error.message).trim().slice(0, 1000)}`);
  }
  let result;
  try { result = JSON.parse(output); } catch { reject('trusted base reconciliation returned invalid JSON'); }
  if (!object(result) || result.ticket !== repair.ticket || result.requested_base !== repair.base
      || result.base !== resolveBaseRef(repair.worktree, repair.base)
      || !['merged cleanly', 'resolved mechanically', 'already up to date'].includes(result.result)
      || !Array.isArray(result.unresolved) || result.unresolved.length
      || !Array.isArray(result.contested) || result.contested.length) {
    reject('trusted base reconciliation left unresolved conflicts or ambiguous evidence');
  }
  return result;
}

function driftPreflight(options, entry, args) {
  const worktree = fs.realpathSync(entry.worktreePath);
  const row = graphTicket(options, entry.id, worktree);
  canonicalPlan(options, row, entry);
  const base = entry.baseRef || args.baseRef;
  canonicalBase(worktree, base, canonicalTicketBase(options, entry.id, row, worktree));
  return deliverPlan({ graphDir: graphDirectory(options, worktree), row, worktree });
}

// @contract: an investigation may precede the first graph; a named or invalid graph still refuses.
function investigationProject(options, worktree) {
  if (!options.graphDir && !process.env.SHIPYARD_GRAPH_DIR && resolveGraphDir([], worktree).how === 'none') return worktree;
  return path.resolve(graphDirectory(options, worktree), '..', '..');
}

function investigationPreflight(options, args, scope) {
  const worktree = fs.realpathSync(args.worktreePath);
  const project = investigationProject(options, worktree);
  if (git(worktree, ['rev-parse', '--show-toplevel']) !== worktree || worktree !== project) {
    reject('investigation worktree differs from the canonical graph repository');
  }
  const expected = path.join(project, '.planning', 'investigations', args.invId);
  if (!/^INV-[A-Za-z0-9-]+$/.test(args.invId || '') || !fs.existsSync(args.invPath || '')
      || fs.realpathSync(args.invPath) !== expected) {
    reject('investigation path differs from the canonical graph location');
  }
  if (args.sourceRevision !== undefined
      && args.sourceRevision !== git(worktree, ['rev-parse', '--verify', 'HEAD^{commit}'])) {
    reject('investigation source revision differs from the canonical repository');
  }
  if (args.sealedLines === undefined) return undefined;
  if (!Array.isArray(args.lines) || args.lines.length !== 1 || !Array.isArray(args.sealedLines)
      || args.sealedLines.length !== 3) {
    reject('sealed sibling lines are accepted only for a single-line investigation re-dispatch with its three siblings');
  }
  const root = path.join(storageDirectory({ ...options, scope }), 'planning-artifacts');
  const verifyScope = {
    invId: args.invId, sourceRevision: args.sourceRevision,
    repository: args.repository, policyHash: args.policyHash,
  };
  const acceptedRepositories = acceptedRepositoryValues(worktree);
  return args.sealedLines.map((line) => verifySealedLine({ root, scope: verifyScope, line, acceptedRepositories }));
}

function fetchReviewFeedback(options, repair) {
  let value;
  if (typeof options.fetchReviewFeedback === 'function') {
    value = options.fetchReviewFeedback(Object.freeze({
      ticket: repair.ticket, pr: repair.pr, worktree: repair.worktree, repo: repair.repo,
    }));
  } else {
    const argv = [path.join(__dirname, 'reviewers.cjs'), 'feedback', String(repair.pr),
      ...(repair.repo ? ['--repo', repair.repo] : [])];
    try {
      value = JSON.parse(execFileSync(process.execPath, argv, {
        cwd: repair.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000, maxBuffer: REVIEW_FEEDBACK_MAX_BYTES + 1,
      }));
    } catch (error) {
      reject(`trusted review feedback could not be fetched: ${String(error.stderr || error.message).trim()}`);
    }
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    reject('trusted review feedback must be serializable');
  }
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > REVIEW_FEEDBACK_MAX_BYTES
      || (repair.needsReviewFix && (!object(value) || value.pr !== repair.pr
        || !Array.isArray(value.threads)
        || value.threads.length > 32
        || value.threads.some((thread) => !object(thread) || typeof thread.id !== 'string'
          || !thread.id.trim() || thread.comments_truncated === true)
        || new Set(value.threads.map((thread) => thread.id)).size !== value.threads.length
        || (value.threads.length === 0
          && (!Array.isArray(value.reviews) || value.reviews.length === 0))
        || (Array.isArray(value.truncated_threads) && value.truncated_threads.length)))) {
    reject('trusted review feedback is missing, incomplete, or exceeds the prompt bound');
  }
  return value;
}

function reviewDispositions(result, feedback) {
  const threads = feedback.threads;
  const dispositions = result.review_dispositions;
  if (result.status === 'escalate') {
    if (dispositions !== undefined && (!Array.isArray(dispositions) || dispositions.length)) {
      reject('escalated review repair cannot request partial thread actions');
    }
    return [];
  }
  if (result.status !== 'fixed' || !threads.length) {
    reject('review repair cannot claim completion without actionable fetched threads');
  }
  const expected = new Set();
  for (const thread of threads) {
    if (!object(thread) || typeof thread.id !== 'string' || !thread.id.trim()
        || Buffer.byteLength(thread.id, 'utf8') > 256 || expected.has(thread.id)) {
      reject('host-fetched review thread IDs are incomplete or ambiguous');
    }
    expected.add(thread.id);
  }
  let serialized;
  try { serialized = JSON.stringify(dispositions); } catch { reject('review dispositions must be serializable'); }
  if (!Array.isArray(dispositions) || dispositions.length !== expected.size || !serialized
      || Buffer.byteLength(serialized, 'utf8') > REVIEW_DISPOSITIONS_MAX_BYTES) {
    reject('review dispositions must cover each fetched thread exactly once within the result bound');
  }
  const seen = new Set();
  for (const item of dispositions) {
    if (!object(item) || Object.keys(item).some((key) => !['thread_id', 'action', 'reply', 'evidence'].includes(key))
        || !expected.has(item.thread_id) || seen.has(item.thread_id)
        || item.action !== 'reply-and-resolve'
        || typeof item.reply !== 'string' || !item.reply.trim()
        || Buffer.byteLength(item.reply, 'utf8') > 800
        || !object(item.evidence)
        || Object.keys(item.evidence).some((key) => !['command', 'result'].includes(key))
        || typeof item.evidence.command !== 'string' || !item.evidence.command.trim()
        || Buffer.byteLength(item.evidence.command, 'utf8') > 300
        || typeof item.evidence.result !== 'string' || !item.evidence.result.trim()
        || Buffer.byteLength(item.evidence.result, 'utf8') > 500) {
      reject('review disposition has an unknown thread, ambiguous action, or missing bounded evidence');
    }
    seen.add(item.thread_id);
  }
  return dispositions;
}

function applyReviewActionsWithReviewers(options, { repair, dispositions, feedback, head }) {
  reviewDispositions({ status: 'fixed', review_dispositions: dispositions }, feedback);
  const current = fetchReviewFeedback(options, repair);
  const snapshot = (value) => JSON.stringify(value.threads.map((thread) => ({
    id: thread.id, comments: thread.comments, comment_count: thread.comment_count,
  })));
  if (snapshot(current) !== snapshot(feedback)
      || current.changes_requested === true) {
    reject('review feedback changed after dispatch; thread actions require a fresh repair round');
  }
  for (const item of dispositions) {
    let reply;
    try {
      reply = JSON.parse(repairEffect(options, repair, 'reply-' + item.thread_id, head, () =>
        hostCommand(options, 'gh', ['api', 'graphql',
        '-f', 'query=mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id body}}}',
        '-f', `id=${item.thread_id}`, '-f', `body=${item.reply}`], {
        cwd: repair.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000, maxBuffer: 8192,
      })));
    } catch (error) {
      reject(`trusted review reply failed for ${item.thread_id}: ${String(error.stderr || error.message).trim().slice(0, 500)}`);
    }
    const posted = reply && reply.data && reply.data.addPullRequestReviewThreadReply
      && reply.data.addPullRequestReviewThreadReply.comment;
    if (!object(posted) || typeof posted.id !== 'string' || posted.body !== item.reply) {
      reject(`trusted review reply was not confirmed for ${item.thread_id}`);
    }
    let resolution;
    try {
      if (options.epicAdmission) {
        const remote = JSON.parse(repairEffect(options, repair, 'resolve-' + item.thread_id, head, () =>
          hostCommand(options, 'gh', ['api', 'graphql', '-f',
            'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}', '-f', `id=${item.thread_id}`], {
            cwd: repair.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, maxBuffer: 8192,
          })));
        const thread = remote.data?.resolveReviewThread?.thread;
        if (thread?.id !== item.thread_id || thread.isResolved !== true) reject('thread resolution was not confirmed');
        resolution = { pr: repair.pr, resolved: 1, failed: [] };
      } else resolution = JSON.parse(hostCommand(options, process.execPath, [path.join(__dirname, 'reviewers.cjs'),
        'resolve', String(repair.pr), item.thread_id,
        ...(repair.repo ? ['--repo', repair.repo] : [])], {
        cwd: repair.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000, maxBuffer: 8192,
      }));
    } catch (error) {
      reject(`trusted review resolution failed for ${item.thread_id}: ${String(error.stderr || error.message).trim().slice(0, 500)}`);
    }
    if (!object(resolution) || resolution.pr !== repair.pr || resolution.resolved !== 1
        || !Array.isArray(resolution.failed) || resolution.failed.length) {
      reject(`trusted review resolution was not confirmed for ${item.thread_id}`);
    }
  }
  return Object.freeze({ applied: true, resolved: dispositions.length });
}

function executorBaseRef(options, entry, row, worktree) {
  if (options.epicAdmission?.kind === 'successor') return options.epicAdmission.inspect().base.ref;
  const graph = readGraphFile(options, 'tickets.json', worktree);
  const deliveryState = readGraphFile(options, 'delivery-state.json', worktree);
  const live = (deliveryState.tickets || deliveryState)[entry.id];
  if ((!row.primary_parent && live?.base !== rootTicketBase(row, live))
      || (live?.epic && row.epic && live.epic !== row.epic)) {
    reject('the live base or epic differs from the canonical ticket graph');
  }
  return resolveBaseRef(worktree, liveTicketBase({ ticket: entry.id, requestedBase: row.pr_base,
    graph, state: deliveryState, graphDir: graphDirectory(options, worktree), worktree }));
}

function executorCommitInput(options, entry) {
  const worktree = fs.realpathSync(entry.worktreePath);
  const row = graphTicket(options, entry.id, worktree);
  canonicalPlan(options, row, entry);
  const epic = options.epicAdmission;
  if (entry.branch !== row.branch || entry.prBase !== (epic?.entry.base?.base || row.pr_base)) {
    reject('executor branch or base contradicts the canonical ticket graph');
  }
  const baseRef = executorBaseRef(options, entry, row, worktree);
  if (epic && (epic.entry.plan !== entry.planSha256
      || git(worktree, ['rev-parse', '--verify', `${baseRef}^{commit}`]) !== epic.entry.base.oid)) {
    reject('executor PLAN and tracking ref must match the prepared successor');
  }
  try { git(worktree, ['merge-base', '--is-ancestor', baseRef, 'HEAD']); }
  catch {
    reject(`worktree ${worktree} does not contain its live base ${baseRef}; merge it before launch: `
      + `node ${path.join(__dirname, 'base-merge.cjs')} ${entry.id} --worktree ${worktree} --base ${baseRef.replace(/^(?:refs\/remotes\/)?origin\//, '')} (without an open PR: git -C ${worktree} merge ${baseRef})`);
  }
  const verification = verificationInput(options, worktree, row);
  refuseNearMiss(verification.planText, verification.verificationAllowList, {
    tickets: readGraphFile(options, 'tickets.json', worktree).tickets,
    board: readGraphFile(options, 'delivery-state.json', worktree), ticket: entry.id });
  const scope = ticketScope(options, row, entry.id, worktree);
  const commit = Object.freeze({
    ticket: entry.id,
    worktree,
    graphDir: graphDirectory(options, worktree),
    baseRef,
    expectedBranch: row.branch,
    expectedBase: git(worktree, ['rev-parse', '--verify', `${baseRef}^{commit}`]),
    expectedHead: git(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']),
    expectedSigner: signingFingerprint(worktree),
    files_modified: scope,
    ...(epic?.kind === 'successor' && { inherited: epic.entry.base.inherited }),
    caseOnlyRenames: require('./delivery-commit-finalizer.cjs').caseOnlyRenamesFromPlan(verification.planText, scope),
    repo: row.repo || null,
    ...verification,
    planDelivery: deliverPlan({ graphDir: graphDirectory(options, worktree), row, worktree }),
  });
  if (epic) assertCoordinatorBaseline(commit, epic.entry.comment_retry);
  return commit;
}

// @security: a coordinator attempt accepts a dirty worktree only on the head and scoped tree its predecessor recorded.
function assertCoordinatorBaseline(commit, retry, evidence) {
  if (!retry) {
    const status = statusIgnoringScratch(commit.worktree, { forJudge: false });
    const bound = evidence && path.resolve(commit.worktree, evidence);
    if (!status.ok || status.entries.some((entry) => path.resolve(commit.worktree, entry.path) !== bound)) {
      reject('worktree already has changes');
    }
    return;
  }
  const now = currentScopedTree(commit);
  if (now.head !== retry.head || now.tree !== retry.tree) reject('comment retry requires the recorded head and scoped tree');
}

function currentScopedTree(commit) {
  return withHiddenRepairArtifacts(commit.worktree, () => scopedTree(commit));
}

function verificationInput(options, worktree, row) {
  const project = path.resolve(graphDirectory(options, worktree), '..', '..');
  const config = options.verificationConfig || loadConfig(project);
  if (config.valid === false) reject('project verification configuration is invalid');
  const planPath = path.resolve(project, row.plan);
  const planStat = fs.lstatSync(planPath);
  if (!planStat.isFile() || planStat.isSymbolicLink() || planStat.size > 8 * 1024 * 1024) {
    reject('approved PLAN must be a bounded regular file');
  }
  const planText = fs.readFileSync(planPath, 'utf8');
  return { planPath, planText,
    planSha256: crypto.createHash('sha256').update(planText).digest('hex'),
    verificationAllowList: options.verificationAllowList !== undefined
      ? options.verificationAllowList : repoValue(config, 'verification_commands', row.repo || null) };
}

// @contract: an unparsable, invalid, empty or over-limit command list adds nothing and never refuses a launch.
function withHostVerification(entry, commit) {
  const { hostVerification: _supplied, ...ticket } = entry;
  try {
    const { commands, not_allowed: refused } = admit(planCommands(commit.planText), commit.verificationAllowList);
    if (refused.length || !commands.length || Buffer.byteLength(JSON.stringify(commands), 'utf8') > HOST_LIST_MAX_BYTES) return ticket;
    return { ...ticket, hostVerification: commands };
  } catch { return ticket; }
}

function verifyCommit(options, commit) {
  if (crypto.createHash('sha256').update(fs.readFileSync(commit.planPath)).digest('hex') !== commit.planSha256) {
    reject('approved PLAN changed during executor or repair dispatch');
  }
  const current = sandboxGrant({ ...options, warn: () => {} }, options.scope, commit, 'verifier');
  if (grantIdentity(current) !== grantIdentity(commit.verificationGrant)) {
    reject('verification sandbox grant changed after dispatch');
  }
  // @invariant: the run lease is renewed after verification, pass or fail; a takeover refusal propagates.
  let passed = false;
  try {
    const verified = verifyPlan({ planText: commit.planText, allowList: commit.verificationAllowList,
      worktree: commit.worktree, stateRoot: storageDirectory({ ...options, scope: options.scope }),
      ticket: commit.ticket, planSha256: commit.planSha256,
      expectedHead: commit.expectedHead, files_modified: commit.files_modified, caseOnlyRenames: commit.caseOnlyRenames,
      sandboxRunner: options.verificationRunner, hostRunner: options.hostVerificationRunner,
      treeDigest: options.verificationTreeDigest, grant: commit.verificationGrant, home: options.home,
      beforeCommand: options.beforeVerificationCommand });
    passed = true;
    return verified;
  } finally {
    options.renewLease(passed);
  }
}

// @contract: a finding left after cleanup refuses the attempt before verification, in the retryable shape.
function cleanTicketComments(options, commit) {
  const { remaining } = cleanWorkingTree({ worktree: commit.worktree, base: commit.expectedBase,
    expectedHead: commit.expectedHead, files_modified: commit.files_modified, caseOnlyRenames: commit.caseOnlyRenames,
    projectRoot: path.resolve(graphDirectory(options, commit.worktree), '..', '..') });
  if (!remaining.length) return;
  options.renewLease(false);
  const places = remaining.map((finding) => `${finding.path}:${finding.line}`).join(', ');
  throw Object.assign(new Error(`comment policy findings remain for ${commit.ticket}: ${places}`), {
    code: 'VERIFICATION_FAILED', status: 'verification_failed', retryable: true, commentFindings: remaining,
    command: ['comment-policy.cjs', 'clean', commit.ticket, '--working-tree'],
    evidence_digest: crypto.createHash('sha256').update(JSON.stringify(remaining)).digest('hex'),
  });
}

function sealPlanningResearch(input, options, scope) {
  const root = path.join(storageDirectory({ ...options, scope }), 'planning-artifacts');
  return sealResearch({ root, scope: { worktree: scope.worktree }, lines: input });
}

function repairResult(input, repair, feedback) {
  const result = input.result;
  if (!object(result) || result.id !== repair.ticket || result.pr !== repair.pr
      || result.pushed !== false || !['fixed', 'no-op', 'escalate'].includes(result.status)) {
    reject('repair result must identify the canonical PR and report pushed=false before sealing');
  }
  for (const name of ['notes', 'hypothesis']) {
    if (typeof result[name] !== 'string' || !result[name].trim()
        || Array.from(result[name]).length > 500) {
      reject(`repair ${name} must be bounded text before sealing`);
    }
  }
  if (input.artifact.worktreePath !== repair.worktree || input.artifact.base !== repair.base
      || input.artifact.branch !== repair.branch) {
    reject('repair artifact differs from canonical worktree, branch, or base');
  }
  if (repair.needsReviewFix) reviewDispositions(result, feedback);
  else if (result.review_dispositions !== undefined) reject('CI-only repair cannot request review actions');
  return result;
}

function hasRepairChanges(worktree) {
  const status = git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  return status.split('\0').some((entry) => entry.length >= 4
    && entry.slice(3) !== roleArtifact.REPAIR_EVIDENCE_NAME
    && !entry.slice(3).startsWith(`${roleArtifact.ARTIFACT_ARCHIVE_DIR}/`));
}

function withHiddenRepairArtifacts(worktree, action) {
  const temporary = fs.mkdtempSync(path.join(path.dirname(worktree), '.shipyard-repair-host-'));
  const moved = [];
  try {
    for (const name of [roleArtifact.REPAIR_EVIDENCE_NAME, roleArtifact.ARTIFACT_ARCHIVE_DIR]) {
      const source = path.join(worktree, name);
      let stat;
      try {
        stat = fs.lstatSync(source);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink() || (name === roleArtifact.REPAIR_EVIDENCE_NAME && !stat.isFile())
          || (name === roleArtifact.ARTIFACT_ARCHIVE_DIR && !stat.isDirectory())) {
        reject('repair evidence path is not a regular host-owned artifact');
      }
      const destination = path.join(temporary, name);
      fs.renameSync(source, destination);
      moved.push({ source, destination });
    }
    const result = action();
    if (result && typeof result.then === 'function') {
      reject('trusted commit finalizer must finish before repair evidence is restored');
    }
    return result;
  } finally {
    for (const { source, destination } of moved.reverse()) fs.renameSync(destination, source);
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function finalizedRepair(options, repair) {
  const expectedSigner = (options.signingFingerprint || signingFingerprint)(repair.worktree);
  return withHiddenRepairArtifacts(repair.worktree, () => {
    if (!repair.resumeCommitted) cleanTicketComments(options, repair);
    const expectedTree = scopedTree(repair).tree;
    const verified = verifyCommit(options, repair);
    const finalized = repairEffect(options, repair, 'sign', repair.expectedHead, () =>
      (options.finalizeCommit || finalizeDeliveryCommit)({
      ticket: repair.ticket,
      worktree: repair.worktree,
      expectedBranch: repair.branch,
      expectedBase: repair.expectedBase,
      expectedHead: repair.expectedHead,
      expectedSigner,
      files_modified: repair.files_modified,
      caseOnlyRenames: repair.caseOnlyRenames,
      graphDir: graphDirectory(options, repair.worktree),
      expectedTree,
      verificationEvidenceDigest: verified.digest,
    }));
    return commitVerificationMatches(finalized, verified.digest);
  });
}

function publishRepair(options, repair, commit) {
  if (typeof options.publishRepair === 'function') return repairEffect(options, repair, 'push', repair.expectedHead,
    () => options.publishRepair(repair, commit));
  if (git(repair.worktree, ['rev-parse', '--verify', 'HEAD^{commit}']) !== commit.commit
      || git(repair.worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']) !== repair.branch) {
    reject('signed repair commit moved before publication');
  }
  let live;
  try {
    live = JSON.parse(execFileSync('gh', ['pr', 'view', String(repair.pr),
      ...(repair.repo ? ['--repo', repair.repo] : []),
      '--json', 'headRefName,baseRefName'], {
      cwd: repair.worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
    }));
  } catch (error) {
    reject(`live repair PR could not be checked: ${String(error.stderr || error.message).trim()}`);
  }
  if (!object(live) || live.headRefName !== repair.branch || live.baseRefName !== repair.base) {
    reject('live repair PR differs from the canonical branch or base');
  }
  try {
    repairEffect(options, repair, 'push', repair.expectedHead, () =>
      hostCommand(options, 'git', ['-C', repair.worktree, 'push',
        ...(options.epicAdmission ? [`--force-with-lease=refs/heads/${repair.branch}:${repair.expectedHead}`] : []),
        'origin', `${commit.commit}:refs/heads/${repair.branch}`], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000,
      }));
  } catch (error) {
    reject(`trusted repair push failed: ${String(error.stderr || error.message).trim()}`);
  }
  options.epicAdmission?.liveRepair(commit.commit);
  return Object.freeze({
    pushed: true,
    commit: commit.commit,
  });
}

function boundedPublication(publication) {
  let serialized;
  try { serialized = JSON.stringify(publication); } catch { reject('trusted repair publisher returned invalid evidence'); }
  if (!object(publication) || publication.pushed !== true || !serialized
      || Buffer.byteLength(serialized, 'utf8') > 2048) {
    reject('trusted repair publisher did not prove a push');
  }
  return publication;
}

function createClaudeDeliveryHost(options = {}) {
  if (!object(options)) reject('options must be an object');
  const suppliedController = options.controller || (options.runtimeHost && options.runtimeHost.controller);
  if (!object(suppliedController) || suppliedController.schema !== 'shipyard.run-controller.v1'
      || typeof suppliedController.assertOwner !== 'function'
      || typeof suppliedController.heartbeat !== 'function') {
    reject('a real run controller with assertOwner and heartbeat is required before dispatch');
  }
  const runtime = options.runtimeHost || (options.createRuntimeHost || createClaudeRuntimeHost)(runtimeOptions(options));
  if (!object(runtime) || typeof runtime.agent !== 'function'
      || typeof runtime.applicationEvidence !== 'function' || !object(runtime.capabilities)
      || !isDurableRecorder(runtime.recorder)) {
    reject('runtime host lacks agent, application evidence, capabilities, or a durable recorder');
  }
  const scope = runtime.scope || options.scope;
  assertScopedWork('executors', { tickets: [] }, scope);
  if (options.scope && (options.scope.run_id !== scope.run_id
      || options.scope.ticket !== scope.ticket
      || path.resolve(options.scope.worktree || '') !== path.resolve(scope.worktree))) {
    reject('runtime scope contradicts the requested run scope');
  }
  suppliedController.assertOwner(scope.run_id);
  const prepared = new Map();
  const repairs = new Map();
  const reviewFeedbacks = new Map();
  const reviewActions = new Map();
  const committedRepairs = new Map();
  let verificationFailure = null;
  let leaseRefusal = null;
  const renewLease = (passed) => {
    try { renewVerifiedLease(suppliedController, scope.run_id, passed); }
    catch (error) { leaseRefusal = error; throw error; }
  };
  let repairActive = false;
  let ciCustody = null;
  const sealArtifact = options.artifactConsumer || ((input) => roleArtifact.seal({
    ...input.artifact,
    result: input.result,
    recorder: runtime.recorder,
    dispatchId: input.record.receipt.dispatch_id,
  }));
  const artifactConsumer = (input) => {
    if (!object(input) || !object(input.artifact) || !object(input.record)
        || !object(input.record.receipt)) reject('artifact consumer requires a finalized dispatch record');
    if (input.artifact.role === 'research') return sealPlanningResearch(input, options, scope);
    if (input.artifact.role === 'executor' && input.result && input.result.status === 'committed') {
      let commit = prepared.get(input.artifact.ticket);
      if (!commit) reject('executor has no trusted commit preflight');
      const files = roleArtifact.inspectExecutorOutput({ ...input.artifact, result: input.result,
        recorder: runtime.recorder, dispatchId: input.record.receipt.dispatch_id });
      commit = require('./delivery-commit-finalizer.cjs').executorCandidate(commit);
      let expectedTree;
      let verified;
      try {
        if (!commit.resumeCommitted) cleanTicketComments({ ...options, scope, renewLease }, commit);
        expectedTree = scopedTree(commit).tree;
        verified = verifyCommit({ ...options, scope, renewLease }, commit);
        if (commit.resumeCommitted && verified.outcome !== 'passed') reject('clean executor resume requires fresh approved verification commands');
      }
      catch (error) {
        if (error.code === 'VERIFICATION_FAILED') verificationFailure = { error, receipt: input.record.receipt };
        throw error;
      }
      const sign = () => (options.finalizeCommit || finalizeDeliveryCommit)({ ...commit,
        expectedTree,
        verificationEvidenceDigest: verified.digest });
      const epic = options.epicAdmission;
      const finalized = epic ? epic.mutate('sign', () => {
        epic.liveSuccessor();
        return commit.expectedHead;
      }, sign) : sign();
      commitVerificationMatches(finalized, verified.digest);
      input = { ...input, artifact: { ...input.artifact, expectedHead: finalized.commit,
        expectedTree, expectedFiles: files } };
    }
    if (input.artifact.role === 'ci-fix' || input.artifact.role === 'review-fix') {
      const repair = repairs.get(input.artifact.ticket);
      if (!repair) reject('repair has no canonical host preflight');
      if (ciCustody) require('./ci-fix-context.cjs').recheck(ciCustody.selector, ciCustody.prepared, options);
      const result = repairResult(input, repair, reviewFeedbacks.get(repair.ticket));
      if (repair.needsReviewFix && result.status === 'fixed') {
        reviewActions.set(repair.ticket, reviewDispositions(result, reviewFeedbacks.get(repair.ticket)));
      }
      const changed = hasRepairChanges(repair.worktree);
      if (changed && result.status !== 'fixed') reject('repair changed files without reporting fixed');
      // @invariant: listed commands may be left unrun, so the host verifies them before any thread is resolved.
      const unchangedReview = !changed && repair.needsReviewFix && result.status === 'fixed'
        && Boolean(withHostVerification({}, repair).hostVerification);
      try {
        if (changed) committedRepairs.set(repair.ticket, finalizedRepair({ ...options, scope, renewLease }, repair));
        else if (unchangedReview) {
          withHiddenRepairArtifacts(repair.worktree, () => verifyCommit({ ...options, scope, renewLease }, repair));
        }
      } catch (error) {
        if (error.code === 'VERIFICATION_FAILED') verificationFailure = { error, receipt: input.record.receipt };
        throw error;
      }
    }
    return sealArtifact(input);
  };
  // @security: launch options reach the runtime with no sandboxGrant unless this run's own grant adds it.
  const register = (grant) => registerClaudeWorkflowHost({
    ...runtime,
    agent: (prompt, launchOptions, ...rest) => {
      if (ciCustody) require('./ci-fix-context.cjs').recheck(ciCustody.selector, ciCustody.prepared, options);
      const supplied = withoutSandboxGrant(launchOptions);
      return runtime.agent(prompt, grant ? { ...supplied, sandboxGrant: grant } : supplied, ...rest);
    },
    ...(typeof runtime.typedGsdCallback === 'function' ? {
      typedGsdCallback: (prompt, launchOptions, ...rest) =>
        runtime.typedGsdCallback(prompt, withoutSandboxGrant(launchOptions), ...rest),
    } : {}),
    controller: suppliedController,
    runId: scope.run_id,
    parallel: options.parallel || parallel,
    artifactConsumer,
    ...(options.artifactPreparer ? { artifactPreparer: options.artifactPreparer } : {}),
  });
  const registered = register(null);
  return Object.freeze({
    run(name, args) {
      if (!WORKFLOWS.includes(name)) reject(`unsupported delivery workflow ${JSON.stringify(name)}`);
      if (!object(args)) reject('workflow args must be an object');
      if (Object.keys(args).some((key) => ['scriptPath', 'host', 'agent', 'parallel', '__createClaudeWorkflowDispatch'].includes(key))) {
        reject('workflow args cannot supply a script path or host resources');
      }
      suppliedController.assertOwner(scope.run_id);
      verificationFailure = null;
      leaseRefusal = null;
      assertScopedWork(name, args, scope);
      const epic = options.epicAdmission || claudeEpicAdmission(options, scope, name, args);
      if (epic && !options.epicAdmission) {
        return createClaudeDeliveryHost({ ...options, epicAdmission: epic, graphDir: epic.graphDir }).run(name, args);
      }
      if (epic) epic.inspect();
      let deliveredArgs = args;
      let grant = null;
      if (name === 'executors' && Array.isArray(args.tickets) && args.tickets.length === 1) {
        const commit = pinVerificationGrant(options, scope, executorCommitInput(options, args.tickets[0]));
        grant = sandboxGrant(options, scope, commit, 'claude');
        roleArtifact.prepareRoleArtifact({ role: 'executor', worktreePath: commit.worktree, newAttempt: true });
        prepared.set(args.tickets[0].id, commit);
        deliveredArgs = { ...args, tickets: [{ ...withHostVerification(args.tickets[0], commit), prBase: commit.baseRef,
          ...(epic ? { dispatch_id: epic.dispatchId } : {}),
          ...(epic?.entry.comment_retry ? { commentFindings: epic.entry.comment_retry.findings } : {}),
          planDelivery: commit.planDelivery }] };
      }
      if (name === 'drift-gate' && Array.isArray(args.tickets)) {
        deliveredArgs = {
          ...args,
          tickets: args.tickets.map((entry) => ({
            ...entry, planDelivery: driftPreflight(options, entry, args),
          })),
        };
      }
      const verifiedSealedLines = name === 'investigation-research'
        ? investigationPreflight(options, args, scope) : undefined;
      let feedback = [];
      let repair;
      let baseCommit;
      if (name === 'fix-round' && Array.isArray(args.prs) && args.prs.length === 1) {
        if (repairActive) reject('a repair round is already active for this host');
        const entry = args.prs[0];
        ciCustody = null;
        const boundRole = entry.needsCiFix ? 'ci-fix' : entry.needsReviewFix && entry.reviewEvidence !== undefined ? 'review-fix' : null;
        if (epic && !boundRole && !entry.needsBaseMerge) reject('protected repair requires host-bound failure or review evidence');
        if (boundRole) {
          if (entry.needsBaseMerge || (boundRole === 'ci-fix' ? entry.needsReviewFix : entry.needsCiFix)) {
            reject(`bound ${boundRole === 'ci-fix' ? 'CI' : 'review'} repair must run as a dedicated round`);
          }
          const evidence = boundRole === 'ci-fix' ? entry.failureEvidence : entry.reviewEvidence;
          const selector = { graphDir: graphDirectory(options, scope.worktree), ticket: scope.ticket,
            worktree: scope.worktree, pr: entry.pr, expected_head: entry.expected_head,
            plan_sha256: entry.plan_sha256, evidence_path: evidence?.path,
            evidence_sha256: evidence?.sha256, role: boundRole };
          const prepared = require('./ci-fix-context.cjs').prepare(selector, options);
          ciCustody = { selector, prepared, role: boundRole };
        }
        repair = pinVerificationGrant(options, scope, repairPreflight(options, entry));
        if (epic) assertCoordinatorBaseline(repair, epic.entry?.comment_retry, ciCustody?.selector.evidence_path);
        const { verificationGrant } = repair;
        grant = sandboxGrant(options, scope, repair, 'claude');
        committedRepairs.delete(repair.ticket);
        reviewActions.delete(repair.ticket);
        if (args.prs[0].needsBaseMerge) {
          const previousHead = repair.expectedHead;
          repair = reconcileRepairBase(options, args.prs[0], repair);
          if (epic) {
            const published = JSON.parse(hostCommand(options, process.execPath, [path.join(__dirname, 'base-merge.cjs'),
              repair.ticket, '--worktree', repair.worktree, '--base', repair.base, '--graph', epic.graphDir,
              '--duty', epic.link.attempt, '--stage', 'publish', '--json'], {
              cwd: repair.worktree, env: epic.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
              timeout: 120000, maxBuffer: 65536,
            }));
            if (published.ticket !== repair.ticket || published.pr !== repair.pr
                || published.head !== repair.expectedHead || published.pushed !== true) {
              reject('guarded base repair publication could not be confirmed');
            }
            return Promise.resolve([{ id: repair.ticket, status: 'fixed', host_publication: published }]);
          }
          if (repair.expectedHead !== previousHead) baseCommit = Object.freeze({ commit: repair.expectedHead });
        } else if (git(repair.worktree, ['merge-base', repair.expectedBase, repair.expectedHead])
            !== repair.expectedBase) {
          reject('repair base moved and requires trusted reconciliation');
        }
        feedback = repair.needsReviewFix ? fetchReviewFeedback(options, repair) : [];
        if (repair.needsReviewFix && typeof options.applyReviewActions !== 'function'
            && (feedback.threads.length === 0
              || feedback.changes_requested === true)) {
          reject('default review actions require complete thread-only feedback; broader findings need a trusted host action handler');
        }
        if (verificationGrant) repair = Object.freeze({ ...repair, verificationGrant });
        repairs.set(repair.ticket, repair);
        reviewFeedbacks.set(repair.ticket, feedback);
        deliveredArgs = { ...args, prs: [{ ...withHostVerification(args.prs[0], repair), planDelivery: repair.planDelivery,
          ...(epic ? { dispatch_id: epic.dispatchId } : {}),
          ...(epic?.entry?.comment_retry ? { commentFindings: epic.entry.comment_retry.findings } : {}),
          ...(ciCustody ? { ...(ciCustody.role === 'ci-fix'
            ? { failureLog: ciCustody.prepared.evidence.text }
            : { reviewEvidence: { path: ciCustody.prepared.evidence.path, sha256: ciCustody.prepared.evidence.sha256 } }),
            ...ciLaunchSelection(args.prs[0], repair.worktree, ciCustody.role) } : {}) }] };
      }
      // @contract: a refused lease renewal surfaces unchanged, not as the artifact failure that wrapped it.
      const verificationResult = (error) => {
        if (leaseRefusal) throw leaseRefusal;
        if (!verificationFailure) throw error;
        const failed = verificationFailure;
        verificationFailure = null;
        const output = delimitedOutput(failedOutputExcerpt({ ...options, scope }, failed.error.evidence_digest));
        return [Object.freeze({ id: scope.ticket, status: 'verification_failed', pushed: false,
          command: failed.error.command, evidence_digest: failed.error.evidence_digest,
          retryable: failed.error.retryable === true,
          summary: failed.error.message.slice(0, 500), receipt: failed.receipt,
          ...(failed.error.commentFindings ? { commentFindings: failed.error.commentFindings } : {}),
          ...(output ? { failed_output: output } : {}) })];
      };
      const workflow = grant ? register(grant) : registered;
      const runWorkflow = (argsForAttempt) => {
        verificationFailure = null;
        const workflowArgs = prepareArgs(name, argsForAttempt, feedback, scope);
        const finalArgs = verifiedSealedLines !== undefined
          ? { ...workflowArgs, sealedLines: verifiedSealedLines } : workflowArgs;
        return Promise.resolve().then(() => withEpicAdmission(epic,
          () => workflow.run(name, { args: finalArgs }))).catch(verificationResult);
      };
      const nextAttempt = (entry, failure, fields) => {
        const previous = failure.receipt?.dispatch_id || entry.dispatch_id || entry.dispatchId;
        return { ...entry, ...fields, dispatch_id: `dispatch-${crypto.randomUUID()}`,
          ...(typeof previous === 'string' && previous ? { previous_dispatch_id: previous } : {}) };
      };
      const settleCommentFinding = (findings, commit) => {
        if (epic && findings) epic.completeWithFinding({ findings, ...currentScopedTree(commit) });
      };
      // @contract: a repair is retried once, for comment findings only; a coordinator run settles them instead.
      const retryRepairComments = (result) => {
        const failure = retryableVerificationFailure(result);
        settleCommentFinding(failure?.commentFindings, repair);
        if (!failure?.commentFindings || epic
            || !scheduleVerificationRetry(suppliedController, scope.run_id, verificationFailureContext(failure))) {
          return result;
        }
        committedRepairs.delete(repair.ticket);
        reviewActions.delete(repair.ticket);
        return runWorkflow({ ...deliveredArgs, prs: [nextAttempt(deliveredArgs.prs[0], failure,
          { commentFindings: failure.commentFindings })] });
      };
      if (!repair) {
        return (async () => {
          let result = await runWorkflow(deliveredArgs);
          if (epic && result?.[0]?.status === 'committed') epic.complete(result[0]);
          settleCommentFinding(result?.[0]?.commentFindings, prepared.get(result?.[0]?.id));
          const failure = name === 'executors' && Array.isArray(deliveredArgs.tickets)
            && deliveredArgs.tickets.length === 1 ? retryableVerificationFailure(result) : null;
          if (!failure || epic) return result;
          const diagnostic = verificationFailureContext(failure);
          if (!scheduleVerificationRetry(suppliedController, scope.run_id, diagnostic)) return result;
          const retryTicket = nextAttempt(deliveredArgs.tickets[0], failure, failure.commentFindings
            ? { commentFindings: failure.commentFindings }
            : { verificationFailure: diagnostic,
              verificationFailureExcerpt: failedOutputExcerpt({ ...options, scope }, failure.evidence_digest) || undefined });
          result = await runWorkflow({ ...deliveredArgs, tickets: [retryTicket] });
          return result;
        })();
      }
      repairActive = true;
      let launched;
      try { launched = runWorkflow(deliveredArgs); }
      catch (error) { repairActive = false; ciCustody = null; return Promise.resolve(verificationResult(error)); }
      return Promise.resolve(launched).then(retryRepairComments).then(async (result) => {
        const bounded = result && result[0];
        if (!bounded || (bounded.status !== 'fixed' && !(bounded.status === 'no-op' && baseCommit))) {
          if (epic && bounded?.receipt && ['no-op', 'escalate'].includes(bounded.status)) epic.complete(bounded);
          return result;
        }
        suppliedController.assertOwner(scope.run_id);
        const commit = committedRepairs.get(repair.ticket) || baseCommit;
        let publication;
        if (commit && repair.needsReviewFix) {
          publication = boundedPublication(await publishRepair(options, repair, commit));
        }
        if (repair.needsReviewFix) {
          const input = Object.freeze({ repair, result: bounded, head: publication ? commit.commit : repair.expectedHead,
            dispositions: reviewActions.get(repair.ticket), feedback });
          try {
            const applied = await (options.applyReviewActions || ((value) =>
              applyReviewActionsWithReviewers(options, value)))(input);
            if (!object(applied) || applied.applied !== true) {
              reject('trusted review-action callback did not prove completion');
            }
          } catch (error) {
            if (publication) reject(`repair push succeeded but review actions failed: ${error.message}`);
            throw error;
          }
        }
        if (!commit) {
          if (epic) epic.complete(result);
          return result;
        }
        if (!publication) publication = boundedPublication(await publishRepair(options, repair, commit));
        committedRepairs.delete(repair.ticket);
        if (epic) {
          require('./dispatch-record.cjs').markEpicTicket(epic, { complete: true });
          epic.complete({ result, publication });
        }
        return result.map((entry) => Object.freeze({ ...entry, status: 'fixed', host_publication: publication }));
      }).catch(verificationResult).finally(() => { repairActive = false; ciCustody = null; });
    },
  });
}

function parseCli(argv) {
  const usage = 'usage: claude-delivery-host.cjs [--preflight] [--workflow <executors|fix-round|drift-gate|investigation-research> --request-file <json>]';
  if (!Array.isArray(argv)) reject(usage);
  if (argv.length === 1 && argv[0] === '--preflight') return { preflightOnly: true };
  const preflightOnly = argv[0] === '--preflight';
  const rest = preflightOnly ? argv.slice(1) : argv;
  if (rest.length !== 4 || rest[0] !== '--workflow'
      || rest[2] !== '--request-file' || !WORKFLOWS.includes(rest[1])
      || typeof rest[3] !== 'string' || !rest[3]) reject(usage);
  return { workflow: rest[1], requestFile: rest[3], preflightOnly };
}

function launchPreflight(worktree, hostOptions, output, needsRepositoryIdentity = false) {
  const stderr = hostOptions.stderr || process.stderr;
  const result = preflight({
    runtime: 'claude',
    scriptDir: __dirname,
    worktree,
    graphDir: inflightGraphDir(hostOptions, worktree),
    scope: 'launch',
    needsRepositoryIdentity,
    host: 'claude-delivery-host.cjs',
    env: hostOptions.preflightEnv || process.env,
    probe: () => (typeof hostOptions.probe === 'function' ? hostOptions.probe()
      : hostOptions.probe || probeClaudeRuntime({ env: process.env })),
  });
  emitPreflight(result, { stdout: output, stderr });
  return result;
}

function readRequest(file) {
  const absolute = path.resolve(file);
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > REQUEST_MAX_BYTES) {
    reject('request file must be a bounded regular file');
  }
  const request = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  assertRequestShape(request);
  return request;
}

function assertRequestShape(request) {
  if (!object(request) || request.schema !== REQUEST_SCHEMA || !object(request.scope)
      || !object(request.args) || Object.keys(request).some((key) => !['schema', 'scope', 'args', 'graph_dir'].includes(key))) {
    reject('request file must contain schema, scope, and serializable args only');
  }
}

function hostScopeFor(workflow, request) {
  if (workflow !== 'investigation-research') return request.scope;
  if (request.scope.ticket !== request.args.invId) {
    reject('investigation scope ticket must match the investigation id');
  }
  const phase = Number(request.scope.phase);
  if (!Number.isSafeInteger(phase) || phase < 1 || phase > 99) {
    reject('investigation run phase cannot form a scoped controller ticket');
  }
  return { ...request.scope, ticket: `T-${String(phase).padStart(2, '0')}-00` };
}

// @contract: pure — no fs, spawn or git; the CLI adds the realpath and repository checks.
function validateRequest(workflow, request) {
  if (!WORKFLOWS.includes(workflow)) reject(`unknown workflow ${workflow}`);
  assertRequestShape(request);
  const hostScope = hostScopeFor(workflow, request);
  assertScopedWork(workflow, request.args, hostScope);
  return Object.freeze({ workflow, request, hostScope });
}

function inflightGraphDir(hostOptions, worktree) {
  if (typeof hostOptions.graphDir === 'string') return hostOptions.graphDir;
  const resolved = resolveGraphDir([], worktree);
  return resolved.how === 'none' ? null : resolved.dir;
}

function ciLaunchSelection(entry, worktree, role = 'ci-fix') {
  const selection = resolveDispatch({ root: worktree, runtime: 'claude', role, signals: entry.signals || {} });
  if ((entry.model !== undefined && entry.model !== selection.model)
      || (entry.effort !== undefined && entry.effort !== selection.effort)) {
    reject(`${role === 'ci-fix' ? 'CI' : 'review'} model or effort differs from native policy`);
  }
  return { model: selection.model, effort: selection.effort, signals: entry.signals || {} };
}

function cliDispatch(workflow, args) {
  const entries = workflow === 'executors' || workflow === 'drift-gate' ? args.tickets
    : workflow === 'fix-round' ? args.prs : args.lines;
  if (!Array.isArray(entries) || !object(entries[0])) {
    reject('CLI request requires one scoped ticket or PR, or four investigation lines');
  }
  const singleLineRedispatch = workflow === 'investigation-research' && entries.length === 1
    && Array.isArray(args.sealedLines) && args.sealedLines.length === 3;
  if (entries.length !== (workflow === 'investigation-research' ? 4 : 1) && !singleLineRedispatch) {
    reject('CLI request requires one scoped ticket or PR, four investigation lines, or one investigation line with its three sealed siblings');
  }
  const first = entries[0];
  const role = workflow === 'executors' ? 'executor'
    : workflow === 'drift-gate' ? 'drift-check'
      : workflow === 'investigation-research' ? 'research'
        : first.needsCiFix === true ? 'ci-fix' : 'review-fix';
  const bound = role === 'ci-fix' || (role === 'review-fix' && first.reviewEvidence !== undefined);
  const selection = bound ? ciLaunchSelection(first, first.worktreePath, role) : first;
  return { dispatch_id: `dispatch-${crypto.randomUUID()}`, role, model: selection.model, effort: selection.effort };
}

async function runClaudeDeliveryCli(argv = process.argv.slice(2), output = process.stdout, hostOptions = {}) {
  const { workflow, requestFile, preflightOnly } = parseCli(argv);
  if (!object(hostOptions)) reject('CLI host options must be an object');
  if (preflightOnly && !requestFile) {
    return launchPreflight(fs.realpathSync(process.cwd()), hostOptions, output);
  }
  const request = readRequest(requestFile);
  const { hostScope } = validateRequest(workflow, request);
  if (request.graph_dir !== undefined) {
    if (typeof request.graph_dir !== 'string' || !path.isAbsolute(request.graph_dir)
        || (hostOptions.graphDir && hostOptions.graphDir !== request.graph_dir)) reject('conflicting canonical graph selector');
    hostOptions = { ...hostOptions, graphDir: request.graph_dir };
  }
  const worktree = fs.realpathSync(hostScope.worktree);
  if (worktree !== hostScope.worktree || git(worktree, ['rev-parse', '--show-toplevel']) !== worktree) {
    reject('CLI run scope must name the canonical repository root');
  }
  const epic = !preflightOnly && claudeEpicAdmission(hostOptions, hostScope, workflow, request.args);
  if (epic) hostOptions = { ...hostOptions, epicAdmission: epic, graphDir: epic.graphDir };
  const checked = launchPreflight(worktree, hostOptions, preflightOnly ? output : { write() {} },
    workflow === 'investigation-research');
  if (preflightOnly) return checked;
  if (!checked.ok) {
    const error = new Error(`claude-delivery-host: preflight found ${checked.findings.length} incompatibilities: ${checked.findings.map((item) => item.code).join(', ')}`);
    error.code = checked.findings[0].code;
    error.hintPrinted = true;
    throw error;
  }
  const ownerId = `claude-cli-${crypto.randomUUID()}`;
  const dispatch = cliDispatch(workflow, request.args);
  if (epic) dispatch.dispatch_id = epic.dispatchId;
  const scope = createRunScope({
    run_id: hostScope.run_id,
    repository_id: worktree,
    graph_dir: graphDirectory(hostOptions, worktree),
    phase: hostScope.phase,
    ticket: hostScope.ticket,
    worktree,
    runtime: 'claude',
    owner_id: ownerId,
    dispatch,
  });
  const controller = createRunController({
    storeDir: path.join(storageDirectory({ ...hostOptions, scope: hostScope }), 'controller'),
    ownerId,
  });
  controller.begin(scope);
  const graphDir = !epic && inflightGraphDir(hostOptions, worktree);
  const inflight = graphDir ? { graphDir, worktree, dispatch_id: dispatch.dispatch_id, pid: process.pid } : null;
  let heartbeatError;
  const heartbeat = setInterval(() => {
    try { controller.heartbeat(scope.run_id); } catch (error) { heartbeatError = error; }
  }, 60000);
  heartbeat.unref();
  const beforeVerificationCommand = inflight ? () => {
    try { refreshInflight(inflight); }
    catch (error) { process.stderr.write(`claude-delivery-host: in-flight row was not refreshed (${error.code || error.message})\n`); }
  } : undefined;
  try {
    if (inflight) {
      recordInflight({ ...inflight, ticket: hostScope.ticket, role: dispatch.role, host: 'claude' });
    }
    let result = await createClaudeDeliveryHost({
      ...hostOptions, scope: hostScope, controller, beforeVerificationCommand,
    }).run(workflow, request.args);
    if (heartbeatError) throw heartbeatError;
    const verificationFailed = Array.isArray(result)
      ? result.find((entry) => entry?.status === 'verification_failed') : null;
    if (verificationFailed) {
      controller.fail(scope.run_id, { reason: verificationFailureReason(verificationFailed) });
    } else controller.complete(scope.run_id);
    const location = boundaryStoreFor(hostScope, hostOptions);
    if (workflow !== 'investigation-research') {
      if (Array.isArray(result)) result = result.map(entry => object(entry) ? { ...entry,
        ...(epic && workflow === 'executors' && entry.status === 'committed' ? { artifact: { ...entry.artifact,
          artifact_ref: entry.artifact_ref, artifact_digest: entry.artifact_digest } } : {}),
        boundary_store: location, run_id: scope.run_id,
        run_store: path.join(storageDirectory({ ...hostOptions, scope: hostScope }), 'controller') } : entry);
      else if (object(result)) result = { ...result, boundary_store: location, run_id: scope.run_id,
        run_store: path.join(storageDirectory({ ...hostOptions, scope: hostScope }), 'controller') };
    }
    output.write(`${JSON.stringify(result)}\n`);
    return result;
  } catch (error) {
    try { controller.fail(scope.run_id, { reason: String(error.message || error).slice(0, 500) }); } catch {}
    throw error;
  } finally {
    clearInterval(heartbeat);
    if (inflight) {
      try { clearInflight(inflight); } catch {}
    }
  }
}

module.exports = Object.freeze({
  WORKFLOWS, REQUEST_SCHEMA, createClaudeDeliveryHost, runClaudeDeliveryCli, validateRequest, boundaryStoreFor,
  consumeEpicAdmission,
  retryableVerificationFailure, verificationFailureContext, verificationFailureReason, scheduleVerificationRetry,
});

if (require.main === module) {
  runClaudeDeliveryCli().then((result) => {
    if (result && result.schema === 'shipyard.host-preflight.v1' && !result.ok) process.exitCode = 1;
  }).catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : error}\n`);
    if (!error?.hintPrinted) process.stderr.write(`${hintForError(error)}\n`);
    process.exitCode = 1;
  });
}
