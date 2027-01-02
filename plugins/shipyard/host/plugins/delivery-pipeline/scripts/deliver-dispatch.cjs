#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const { computeFront, boardHolds, noCiHold, NO_CI_WHY } = require('./front.cjs');
const { classify, isGreen, unavailableNote, withoutPdfReview, CHECK_FIELDS } = require('./check-state.cjs');
const { resolveGraphDir, resolveBaseRef, declaredFiles } = require('./graph-dir.cjs');
const { liveTicketBase, mergedParentBase, rootTicketBase, resolveTicketBase } = require('./ticket-base.cjs');
const { ensureDependencies } = require('./worktree-deps.cjs');
const { assertCanonicalGraph } = require('./plan-delivery.cjs');
const claudeHost = require('./claude-delivery-host.cjs');
const claudeDecomposeHost = require('./claude-decompose-host.cjs');
const { phaseDirectoryNames, resolvePhaseArtifact } = require('./planning-writer-lease.cjs');
const codexHost = require('./codex-delivery-host.cjs');
const claudeRoleHost = require('./claude-role-host.cjs');
const sentinelPreflight = require('./sentinel-preflight.cjs');
const prHygiene = require('./pr-hygiene.cjs');
const { COMMENT_POLICY_SENTENCE } = require('./comment-policy.cjs');
const { recordPr, readLedger } = require('./pr-ledger.cjs');
const { buildContextPacket } = require('./context-packet.cjs');
const modelPolicy = require('./model-policy.cjs');
const pipelineConfig = require('./pipeline-config.cjs');
const runWaker = require('./run-waker.cjs');
const { repositoryIdentity, buildSubject, resolveIntegrationBranch, GIT_SCOPE_KEYS } = require('./architecture-target.cjs');
const epicAdmission = require('./epic-admission.cjs');
const { canonicalRef, bindEpic, bindEffectTarget, bindRemoteRefTarget, bindRemotePrTarget, createRunController, effectProcessPresent, runEffectCommand, digest } = require('./run-controller.cjs');
const { createGraphRunStore, epicKey } = require('./run-store.cjs');
const { graphEpicRecords } = require('./front.cjs');
const { validOid, verifiesPrBinding } = require('./ticket-pr-match.cjs');
const { isDevelopmentArtifact } = require('./development-artifacts.cjs');

const { preflight, emitPreflight, launchEnvironment, resolveHostEnvironment } = require('./runtime-context.cjs');
const { hintForError } = require('./refusal-hints.cjs');
const DELIVERY_HOSTS = Object.freeze({ codex: 'codex-delivery-host.cjs', claude: 'claude-delivery-host.cjs' });
// @contract: epic-flow PRs (base is the epic or a same-epic parent branch) carry pdf-review:skip, ensured pre-push.
const PDF_REVIEW_SKIP = 'pdf-review:skip';
const PDF_REVIEW_SKIP_DESCRIPTION = 'Epic-flow PR: pdf-review runs on the epic PR';
const epicFlowBase = (base, row, graph) => typeof row.epic === 'string' && row.epic !== '' && (base === row.epic
  || Object.values(object(graph) && object(graph.tickets) ? graph.tickets : {}).some((t) => object(t) && t.epic === row.epic && t.branch === base));

const ROLE_BUCKETS = Object.freeze({
  executor: Object.freeze(['execute']),
  'pr-sentinel': Object.freeze(['fix', 'finalize', 'merge']),
});

const RESEARCH_LINES = Object.freeze({
  'system-state': 'system state',
  alternatives: 'alternatives',
  constraints: 'constraints',
  risks: 'risks and unknowns',
});
const RESEARCH_LINE_IDS = Object.freeze(Object.keys(RESEARCH_LINES));
const PLANNING_SOURCE_FILES = Object.freeze(['PROBLEM.md', 'RESEARCH-CONTRACT.md', 'DECISIONS.md']);
const PLANNING_SOURCE_MAX_BYTES = 8 * 1024 * 1024;

const EXIT_CODES = Object.freeze({ running: 0, 'exited-ok': 0, 'exited-failed': 1, lost: 2 });

function fail(code, message) {
  const error = new Error(`deliver-dispatch: ${message}`);
  error.code = code;
  throw error;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function git(dir, argv) {
  return execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function readJsonBounded(file, maxBytes = 8 * 1024 * 1024) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { return null; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isInsidePath(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const graphRemedy = (flag) => `pass ${flag} <project>/.planning/graph or set SHIPYARD_GRAPH_DIR; for a graph kept in a `
  + 'linked project worktree, name <that worktree>/.planning/graph';

function canonicalizeGraphDir(dir, worktree, source) {
  let resolved;
  try { resolved = fs.realpathSync(dir); }
  catch { return fail('GRAPH_UNRESOLVED', `canonical graph directory is unavailable: ${dir}; pass --graph-dir <project>/.planning/graph`); }
  try { assertCanonicalGraph({ graphDir: resolved, worktree, source }); }
  catch (error) { fail(error.code || 'GRAPH_NOT_CANONICAL', error.message.replace(/^plan-delivery: /, '')); }
  return resolved;
}

function resolveLaunchGraphDir({ worktree, explicitGraphDir }) {
  if (explicitGraphDir) {
    if (!fs.existsSync(path.join(explicitGraphDir, 'tickets.json'))) {
      fail('GRAPH_UNRESOLVED', `no canonical ticket graph found (looked in ${explicitGraphDir})`);
    }
    return canonicalizeGraphDir(explicitGraphDir, worktree, 'flag');
  }
  const resolved = resolveGraphDir([], worktree);
  if (resolved.how === 'none' || !fs.existsSync(path.join(resolved.dir, 'tickets.json'))) {
    fail('GRAPH_UNRESOLVED', `no canonical ticket graph found (looked in ${resolved.dir}); ${graphRemedy('--graph-dir')}`);
  }
  return canonicalizeGraphDir(resolved.dir, worktree, resolved.how);
}

function buildSignals(row) {
  const signals = {};
  if (row.risk !== undefined) signals.risk = row.risk;
  if (row.human_checkpoint === true) signals.checkpoint = true;
  return signals;
}

function contextReadPaths(planText) {
  const lines = planText.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Context\s*\(Reads\)\s*$/i.test(line.trim()));
  if (start === -1) return [];
  const section = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    section.push(line);
  }
  const text = section.join('\n');
  const re = /`([^`\s]+\.[A-Za-z0-9]+)(?::\d+(?:-\d+)?)?`/g;
  const seen = new Set();
  const out = [];
  let match;
  while ((match = re.exec(text))) {
    const found = match[1];
    if (seen.has(found)) continue;
    seen.add(found);
    out.push(found);
  }
  return out;
}

function sentinelRoundPrs(tickets, state, front) {
  const ids = [...front.actionable.fix, ...front.actionable.finalize, ...front.actionable.merge];
  return ids.map((ticketId) => {
    const row = tickets[ticketId] || {};
    const s = state[ticketId] || {};
    const base = s.pr_base || s.base || row.pr_base;
    return { ticket: ticketId, base, ...(row.repo ? { repo: row.repo } : {}) };
  });
}

function buildExecutorPacket({ worktreePath, row, id, planPath, planSha256, planInWorktree, sourceRevision, planText, graphDir }) {
  const scope = { files_modified: declaredFiles(row, id, graphDir) };
  const roleContext = {
    plan: { path: row.plan, sha256: planSha256 },
    scope,
    acceptance: [],
    verification: [],
    backlog: [],
    ...(planInWorktree ? {} : { planSha256 }),
  };
  const options = {
    root: worktreePath,
    role: 'executor',
    subject: id,
    sourceRevision,
    policy: modelPolicy.POLICY,
    policyHash: modelPolicy.POLICY_HASH,
    scope,
    acceptance: [],
    verification: [],
    roleContext,
    backend: 'unspecified',
  };
  if (planInWorktree) {
    options.requiredRefs = [planPath, ...contextReadPaths(planText)];
  }
  return buildContextPacket(options);
}

function buildClaudeExecutorRequest({ id, row, worktreePath, planPath, planSha256, packet, hygiene, projectRoot, resolve, attempt }) {
  const signals = buildSignals(row);
  const selection = (resolve || pipelineConfig.resolveDispatch)({
    root: projectRoot || worktreePath, runtime: 'claude', role: 'executor', signals,
  });
  const entry = {
    id,
    branch: row.branch,
    planPath,
    planSha256,
    worktreePath,
    prBase: row.pr_base,
    model: selection.model,
    effort: selection.effort,
    signals,
    contextPacket: packet,
    contextPacketRequired: true,
  };
  return {
    schema: claudeHost.REQUEST_SCHEMA,
    scope: { run_id: attempt || `deliver-${crypto.randomUUID()}`, ticket: id, phase: phaseNumber(row.phase), worktree: worktreePath },
    args: {
      tickets: [entry],
      ...(hygiene ? { prBodyGuide: prHygiene.NEUTRAL_PR_BODY_GUIDE, deliveryRulesHint: prHygiene.NEUTRAL_DELIVERY_RULES_HINT } : {}),
    },
  };
}

function phaseNumber(value) {
  const match = /^0*(\d+)(?:-|$)/.exec(String(value));
  if (!match || Number(match[1]) < 1) fail('INVALID_PHASE', `ticket phase ${value} has no positive phase number`);
  return Number(match[1]);
}

function buildCodexExecutorRequest({ id, row, worktreePath, planSha256, attempt }) {
  return {
    scope: {
      run_id: attempt || `deliver-${crypto.randomUUID()}`, ticket: id, phase: phaseNumber(row.phase),
      worktree: worktreePath, runtime: 'codex', provider: 'openai',
    },
    role: 'executor',
    signals: buildSignals(row),
    context: {
      prompt: `Implement ticket ${id}${row.title ? ` (${row.title})` : ''} exactly as its delivered PLAN describes, `
        + `within its files_modified, and run its Verification commands to green. ${COMMENT_POLICY_SENTENCE}`,
      plan_sha256: planSha256,
    },
  };
}

function dispatchStateDir(options = {}) {
  return options.stateDir || path.join(os.homedir(), '.local', 'state', 'shipyard', 'dispatch');
}

function prepareDispatchDir(options) {
  const stateDir = dispatchStateDir(options);
  const dispatchId = `dd-${crypto.randomUUID()}`;
  const dir = path.join(stateDir, dispatchId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dispatchId, dir };
}

function writeRequestFile(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return file;
}

// @invariant: no intermediate shell — process.execPath is invoked directly (Pitfall 3).
function spawnDetached({ dir, dispatchId, hostScript, hostArgs, worktreePath, graphDir, ticket, role, runtime, options }) {
  const inputFlag = hostArgs.includes('--request-file') ? '--request-file' : '--args-file';
  const request = readJsonBounded(hostArgs[hostArgs.indexOf(inputFlag) + 1]);
  const boundaryStore = request?.scope
    ? (runtime === 'claude' ? claudeHost : codexHost).boundaryStoreFor(request.scope) : null;
  const resultFile = path.join(dir, 'result.jsonl');
  const logFile = path.join(dir, 'host.log');
  const outFd = fs.openSync(resultFile, 'a');
  const errFd = fs.openSync(logFile, 'a');
  const spawnFn = options.spawn || spawn;
  const admission = options.epicDispatch;
  const env = launchEnvironment(options.launchResolved || null,
    { ...process.env, ...(options.env || {}), SHIPYARD_GRAPH_DIR: graphDir });
  delete env.SHIPYARD_EPIC_ATTEMPT;
  delete env.SHIPYARD_EPIC_BINDING;
  let child;
  try {
    if (admission) {
      epicAdmission.advanceDispatch(admission, options);
      env.SHIPYARD_EPIC_ATTEMPT = admission.guard || admission.claim;
    }
    child = spawnFn(process.execPath, [hostScript, ...hostArgs], {
      cwd: worktreePath,
      detached: true,
      stdio: ['ignore', outFd, errFd],
      env,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  child.on('error', (error) => {
    try { fs.appendFileSync(logFile, `deliver-dispatch: spawn error: ${error.message}\n`); } catch { /* best-effort */ }
  });
  child.unref();
  if (admission) epicAdmission.advanceDispatch({ ...admission, pid: child.pid }, options);
  const record = {
    dispatch_id: dispatchId, ticket, role, runtime, graph_dir: graphDir, boundary_store: boundaryStore,
    pid: child.pid, result: resultFile, log: logFile, started_at: new Date().toISOString(),
    ...(admission ? { attempt: admission.guard || admission.claim } : {}),
  };
  fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify(record));
  return Object.freeze({ dispatch_id: dispatchId, ticket, role, runtime, log: logFile, result: resultFile,
    boundary_store: boundaryStore, boundary_store_status: 'pending', boundary_dispatch_id: null,
    ...(admission ? { attempt: admission.guard || admission.claim } : {}) });
}

function launchPrSentinel({ args, row, projectRoot, graphDir, dispatchId, dir, options }) {
  if (args.runtime === 'claude') {
    const request = {
      schema: claudeRoleHost.REQUEST_SCHEMA,
      role: 'pr-sentinel',
      worktree: projectRoot,
      phase: String(row.phase),
    };
    const hostScript = options.roleHostScript || path.join(__dirname, 'claude-role-host.cjs');
    const argsFile = writeRequestFile(dir, 'args.json', request);
    return spawnDetached({
      dir, dispatchId, hostScript, hostArgs: ['--args-file', argsFile],
      worktreePath: projectRoot, graphDir, ticket: args.ticket, role: args.role, runtime: args.runtime, options,
    });
  }
  const request = {
    scope: {
      run_id: options.epicDispatch?.guard || `deliver-${crypto.randomUUID()}`, ticket: args.ticket, phase: phaseNumber(row.phase),
      worktree: projectRoot, runtime: 'codex', provider: 'openai',
    },
    role: 'pr-sentinel',
    signals: buildSignals(row),
    context: {
      prompt: `Guard the open pull request of ticket ${args.ticket}: read its live CI and review state, perform the `
        + 'documented sentinel duty for it, and report what you performed or refused.',
    },
  };
  codexHost.validateArgs({ role: request.role, signals: request.signals, context: request.context });
  const hostScript = options.codexHostScript || path.join(__dirname, 'codex-delivery-host.cjs');
  const argsFile = writeRequestFile(dir, 'args.json', request);
  return spawnDetached({
    dir, dispatchId, hostScript, hostArgs: ['--args-file', argsFile],
    worktreePath: projectRoot, graphDir, ticket: args.ticket, role: args.role, runtime: args.runtime, options,
  });
}

function loadTicket(graphDir, ticket) {
  const graph = readJsonBounded(path.join(graphDir, 'tickets.json'));
  const row = graph && object(graph.tickets) ? graph.tickets[ticket] : undefined;
  if (!object(row)) fail('UNKNOWN_TICKET', `ticket ${ticket} has no canonical graph entry in ${graphDir}; `
    + 'for a ticket that belongs to another repository or to a graph kept in a linked project worktree, '
    + 'pass --graph-dir <project>/.planning/graph of the project that owns it');
  const rawState = readJsonBounded(path.join(graphDir, 'delivery-state.json')) || {};
  return { graph, row, state: object(rawState) && object(rawState.tickets) ? rawState.tickets : rawState };
}

async function launch(argv, options = {}) {
  const args = parseLaunchArgs(argv);
  const cwd = options.cwd || process.cwd();
  let worktreePath;
  try { worktreePath = fs.realpathSync(cwd); }
  catch { return fail('USAGE', `worktree ${cwd} does not exist`); }

  const graphDir = resolveLaunchGraphDir({ worktree: worktreePath, explicitGraphDir: args.graphDir });
  const { graph, row, state } = loadTicket(graphDir, args.ticket);
  const buckets = ROLE_BUCKETS[args.role];
  if (!buckets) fail('UNSUPPORTED_ROLE', `role ${args.role} is not supported by deliver-dispatch`);
  const protectedTarget = epicAdmission.targetMode(graphDir, args.ticket, row, state[args.ticket], worktreePath) !== 'legacy';
  let successor;
  let front;

  if (protectedTarget && args.role === 'executor') {
    if (!args.claim) fail('CLAIM_REQUIRED', 'an active or draining epic executor requires a prepared successor claim');
    successor = epicAdmission.inspectNative({ ...args, graphDir, worktree: worktreePath }, options);
  } else if (!protectedTarget) {
    if (args.claim) fail('CLAIM_REFUSED', 'the selected target has no protected successor scope');
    front = (options.computeFront || computeFront)(graph.tickets, state,
      { ...boardHolds(graphDir, graph.tickets, state), ...(options.frontOptions || {}) });
    if (!buckets.some((bucket) => (front.actionable[bucket] || []).includes(args.ticket))) {
      fail('NOT_ACTIONABLE', `${args.ticket} is not actionable for role ${args.role}`);
    }
  }

  const projectRoot = path.resolve(graphDir, '..', '..');
  const launchEnv = { ...process.env, ...(options.env || {}), SHIPYARD_GRAPH_DIR: graphDir };
  const scriptDir = options.hostScriptDir || __dirname;
  const gate = preflight({
    host: DELIVERY_HOSTS[args.runtime], runtime: args.runtime, scriptDir, worktree: worktreePath,
    scope: 'launch', graphDir, env: launchEnv,
  });
  if (!gate.ok) {
    emitPreflight(gate, { stdout: { write() {} }, stderr: options.preflightStderr || process.stderr });
    fail('PREFLIGHT_REFUSED', `preflight refused the launch with ${gate.findings.length} incompatibilities`);
  }
  let launchResolved = null;
  try { launchResolved = resolveHostEnvironment({ scriptDir, runtime: args.runtime, env: launchEnv, flags: {} }); }
  catch { launchResolved = null; }
  options = { ...options, launchResolved };
  if (protectedTarget && !options.spawn) {
    const host = args.runtime === 'codex' ? codexHost : args.role === 'pr-sentinel' ? claudeRoleHost : claudeHost;
    if (typeof host.consumeEpicAdmission !== 'function') {
      fail('NATIVE_ADMISSION_REQUIRED', 'the installed native host lacks the fenced epic admission boundary');
    }
  }
  const { dispatchId, dir } = prepareDispatchDir(options);

  if (args.role === 'pr-sentinel') {
    if (args.claim) fail('USAGE', 'pr-sentinel uses its own guard attempt');
    if (protectedTarget && worktreePath !== projectRoot) {
      fail('WORKTREE_SCOPE', 'start Step 4 from the canonical phase checkout');
    }
    const guard = protectedTarget ? epicAdmission.guardAttempt({ ...args, graphDir, dispatchId }, options) : null;
    const releaseCapacity = guard ? null : epicAdmission.legacyGuardCapacity({ ...args, graphDir, dispatchId }, launchEnv);
    if (guard) options.epicDispatch = { graphDir, guard: guard.guard, dispatchId };
    const preflightFn = options.preflightRound || sentinelPreflight.preflightRound;
    try {
      await preflightFn({
        projectWorktree: worktreePath, graphDir,
        ...(guard ? { guard: guard.guard, env: launchEnv, observePr: options.observePr }
          : { prs: sentinelRoundPrs(graph.tickets, state, front), env: launchEnv, keepLocal: args.runtime === 'claude' }),
        ...(options.preflightRun ? { run: options.preflightRun } : {}),
      });
      if (guard) epicAdmission.verifyGuard({ graphDir, guard: guard.guard }, options);
    } catch (error) {
      if (guard) {
        try {
          epicAdmission.reconcileAttempt({ graphDir, guard: guard.guard }, { ...options, observeReceipt: undefined });
        } catch (recovery) {
          throw Object.assign(new Error(`${error.message || error}\nGuard ${guard.guard}: ${recovery.message}`, { cause: error }),
            { code: error.code || recovery.code });
        }
      }
      releaseCapacity?.();
      throw error;
    }
    return launchPrSentinel({ args, row, projectRoot, graphDir, dispatchId, dir, options });
  }

  if (successor) options.epicDispatch = { claim: successor.attempt, graphDir, dispatchId };
  try { if (!successor) (options.ensureDependencies || ensureDependencies)(worktreePath); }
  catch (error) { fail(error.code || 'DEPENDENCIES_UNAVAILABLE', error.message.replace(/^worktree-deps: /, '')); }

  const planPath = path.resolve(projectRoot, row.plan);
  let planBytes;
  try { planBytes = fs.readFileSync(planPath); }
  catch { return fail('PLAN_UNAVAILABLE', `canonical plan is unavailable: ${planPath}`); }
  const planSha256 = crypto.createHash('sha256').update(planBytes).digest('hex');
  if (successor && planSha256 !== successor.plan) fail('CANDIDATE_CHANGED', 'the source plan changed after preparation');
  const planInWorktree = isInsidePath(worktreePath, planPath);
  const sourceRevision = git(worktreePath, ['rev-parse', 'HEAD']);

  let packet;
  try {
    packet = buildExecutorPacket({
      worktreePath, row, id: args.ticket, planPath, planSha256, planInWorktree, sourceRevision, graphDir,
      planText: planBytes.toString('utf8'),
    });
  } catch (error) {
    if (error && error.code) throw error;
    fail('GRAPH_UNAVAILABLE', error.message);
  }
  const hygiene = prHygiene.applies({ root: projectRoot, ref: row.pr_base });

  if (args.runtime === 'claude') {
    const request = buildClaudeExecutorRequest({ id: args.ticket,
      row: successor ? { ...row, pr_base: successor.base.base } : row,
      worktreePath, planPath, planSha256, packet, hygiene, projectRoot, attempt: successor?.attempt });
    claudeHost.validateRequest('executors', request);
    const hostScript = options.claudeHostScript || path.join(__dirname, 'claude-delivery-host.cjs');
    const requestFile = writeRequestFile(dir, 'request.json', request);
    return spawnDetached({
      dir, dispatchId, hostScript, hostArgs: ['--workflow', 'executors', '--request-file', requestFile],
      worktreePath, graphDir, ticket: args.ticket, role: args.role, runtime: args.runtime, options,
    });
  }

  const request = buildCodexExecutorRequest({ id: args.ticket, row, worktreePath, planSha256, attempt: successor?.attempt });
  codexHost.validateArgs({ role: request.role, signals: request.signals, context: request.context });
  const hostScript = options.codexHostScript || path.join(__dirname, 'codex-delivery-host.cjs');
  const argsFile = writeRequestFile(dir, 'args.json', request);
  return spawnDetached({
    dir, dispatchId, hostScript, hostArgs: ['--args-file', argsFile],
    worktreePath, graphDir, ticket: args.ticket, role: args.role, runtime: args.runtime, options,
  });
}

function readRecord(stateDir, dispatchId) {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, dispatchId, 'record.json'), 'utf8')); }
  catch { return null; }
}

function readResult(resultFile) {
  let raw = '';
  try {
    const stat = fs.lstatSync(resultFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) return null;
    raw = fs.readFileSync(resultFile, 'utf8');
  } catch { return null; }
  const lines = raw.split('\n').filter((line) => line.trim());
  if (!lines.length) return null;
  try { return JSON.parse(lines[lines.length - 1]); } catch { return null; }
}

// @security: EPERM means the pid belongs to another user, so it still counts as live.
function pidLive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function statusOnce(dispatchId, options = {}) {
  const record = readRecord(dispatchStateDir(options), dispatchId);
  if (!record) return Object.freeze({ dispatch_id: dispatchId, status: 'lost' });
  const isLive = (options.pidLive || pidLive)(record.pid);
  if (isLive) {
    return Object.freeze({
      dispatch_id: dispatchId, status: 'running', ticket: record.ticket, role: record.role, runtime: record.runtime,
      boundary_store: record.boundary_store || null, boundary_store_status: 'pending', boundary_dispatch_id: null,
    });
  }
  const result = readResult(record.result);
  const locations = (Array.isArray(result) ? result : [result]).filter(entry => typeof entry?.boundary_store === 'string'
    && path.isAbsolute(entry.boundary_store));
  const location = new Set(locations.map(entry => entry.boundary_store)).size === 1 ? locations[0] : null;
  return Object.freeze({
    dispatch_id: dispatchId,
    status: result ? 'exited-ok' : 'exited-failed',
    ticket: record.ticket,
    role: record.role,
    runtime: record.runtime,
    boundary_store: location?.boundary_store || record.boundary_store || null,
    boundary_store_status: location ? 'available' : 'pending',
    run_id: location?.run_id || null, run_store: location?.run_store || null,
    boundary_dispatch_id: location?.boundary_dispatch_id || location?.dispatch_id || location?.receipt?.dispatch_id || null,
    ...(result ? { result } : {}),
  });
}

async function waitOnce(dispatchId, options = {}) {
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15 * 60 * 1000;
  const intervalMs = Number.isSafeInteger(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 2000;
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = clock() + timeoutMs;
  for (;;) {
    const current = statusOnce(dispatchId, options);
    if (current.status !== 'running') {
      if (current.status !== 'lost') {
        const record = readRecord(dispatchStateDir(options), dispatchId);
        const recordWakeEventFn = options.recordWakeEvent || runWaker.recordWakeEvent;
        try {
          recordWakeEventFn({
            graph_dir: record && record.graph_dir,
            run_id: dispatchId,
            kind: 'dispatch',
            event_id: `deliver-dispatch:${dispatchId}`,
            reason: current.status,
          });
        } catch { /* best-effort */ }
      }
      return Object.freeze({ ...current, exit_code: EXIT_CODES[current.status] });
    }
    const remaining = deadline - clock();
    if (remaining <= 0) return Object.freeze({ ...current, exit_code: 3 });
    await sleep(Math.min(intervalMs, remaining));
  }
}

function execStep(file, args, cwd, env) {
  return execFileSync(file, args, { cwd, env, timeout: 120000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
}

const PUBLISH_FLAGS = ['boundary-store', 'dispatch-id', 'artifact', 'artifact-digest'];

function exactFlags(argv, fields, aliases = {}) {
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    const key = aliases[flag] || flag.slice(2);
    if (!flag.startsWith('--') || !fields.includes(key) || !value || value.startsWith('--') || Object.hasOwn(values, key)) {
      fail('USAGE', 'expected supported, unique flags with values');
    }
    values[key] = value;
  }
  return values;
}

function publish(argv, options = {}) {
  const [ticket, ...flags] = argv;
  if (!/^T-\d+-\d+$/.test(ticket || '')) fail('USAGE', 'publish requires an exact ticket selector');
  const input = exactFlags(flags, [...PUBLISH_FLAGS, 'graph-dir', 'claim']);
  if (PUBLISH_FLAGS.some(key => !input[key])) fail('USAGE', 'publish requires the boundary store, dispatch ID, artifact and digest');
  const worktree = fs.realpathSync(options.cwd || process.cwd());
  const graphDir = resolveLaunchGraphDir({ worktree, explicitGraphDir: input['graph-dir'] });
  if (input.claim) return ticketPublication({ ticket, graphDir, worktree, input, options });
  if (options.run && !git(worktree, ['remote']).split('\n').includes('origin')) {
    const { row } = loadTicket(graphDir, ticket);
    if (!legacyPublishAllowed(graphDir, ticket, row, worktree, true)) {
      fail('EPIC_OWNER_REQUIRED', 'the protected publish target requires its current epic owner and bound claim');
    }
    return legacyPublishFixture(argv, { ...options, env: effectEnvironment(options) });
  }
  return legacyPublication({ ticket, graphDir, worktree, input, options });
}

function legacyPublishAllowed(graphDir, ticket, row, worktree, includeOutstanding = false) {
  if (graphEpicRecords(graphDir).some(record => (record.requested_mode || record.mode !== 'legacy')
      && (record.identity.phase === phaseNumber(row.phase) || record.membership.includes(ticket)))) return false;
  const controller = createRunController();
  const board = loadTicket(graphDir, ticket).state[ticket] || {};
  const recorded = readLedger(graphDir).entries[ticket];
  const lookup = target => controller.lookupProtectedTarget(target, { includeOutstanding }).status === 'legacy';
  const branches = [...new Set([row.branch, board.pr_branch, recorded?.head].filter(Boolean))];
  for (const repo of new Set([row.repo, board.repo, recorded?.repo].filter(Boolean))) {
    for (const branch of branches) {
      const query = { repo, branch, ticket, relatedBranches: [board.base].filter(Boolean) };
      if (!lookup(bindRemoteRefTarget(query)) || [recorded?.number, board.pr_binding?.number, board.pr]
        .filter(Number.isSafeInteger).some(number => !lookup(bindRemotePrTarget({ ...query, number })))) return false;
    }
  }
  for (const checkout of new Set([worktree, board.repo_resolution?.repository_root].filter(dir => dir && fs.existsSync(dir)))) {
    for (const branch of branches) {
      const target = bindEffectTarget({ worktree: checkout, ticket, branch, canonicalBranch: row.branch,
        relatedBranches: [board.base].filter(Boolean), ...((recorded?.number || board.pr) ? { pr: recorded?.number || board.pr } : {}) });
      if (!lookup(target)) return false;
    }
  }
  return true;
}

function legacyPublishFixture(argv, options) {
  const ticket = argv[0];
  const boundary = ['--boundary-store', '--dispatch-id', '--artifact', '--artifact-digest'];
  if (!ticket || ticket.startsWith('--') || boundary.some((name) => !flagValue(argv, name))) {
    fail('USAGE', `usage: deliver-dispatch.cjs publish <ticket> ${boundary.map((name) => `${name} <v>`).join(' ')} [--graph-dir <d>]`);
  }
  const worktree = fs.realpathSync(options.cwd || process.cwd());
  const graphDir = resolveLaunchGraphDir({ worktree, explicitGraphDir: flagValue(argv, '--graph-dir') });
  const { graph, row, state } = loadTicket(graphDir, ticket);
  const board = object(state[ticket]) ? state[ticket] : {};
  const base = board.base;
  if (typeof base !== 'string' || !base) fail('BASE_UNRESOLVED', `ticket ${ticket} has no live base on the delivery board`);
  const branch = row.branch;
  const repository = board.repo;
  const repoArgs = repository ? ['--repo', repository] : [];
  const checkout = object(board.repo_resolution) && board.repo_resolution.repository_root;
  if (board.repo && !checkout) fail('PUBLISH_REFUSED', `ticket ${ticket} belongs to ${board.repo} but no checkout of it is resolved`);
  const root = checkout || path.resolve(graphDir, '..', '..');
  const projectRoot = path.resolve(graphDir, '..', '..');
  const step = (name, file, args) => {
    try { return (options.run || execStep)(file, args, worktree, options.env); } catch (error) {
      return fail('PUBLISH_REFUSED', `${name} refused: ${`${error.stderr || ''}${error.stdout || ''}`.trim() || error.message}`);
    }
  };
  const script = (name, args) => step(name, process.execPath, [path.join(__dirname, `${name}.cjs`), ...args]);
  const gate = ['--worktree', worktree, '--base', base];
  const artifact = ['--role', 'executor', '--ticket', ticket, ...gate, ...boundary.flatMap((name) => [name, flagValue(argv, name)])];
  if (row.plan || row.file) artifact.push('--plan-path', path.resolve(projectRoot, row.plan || row.file));

  const head = step('branch check', 'git', ['symbolic-ref', '--short', 'HEAD']).trim();
  if (head !== branch) fail('PUBLISH_REFUSED', `branch check refused: the worktree is on ${head || 'a detached HEAD'}, the ticket branch is ${branch}`);
  if (!step('did-work gate', 'git', ['log', '--oneline', `${base}..HEAD`]).trim()) fail('PUBLISH_REFUSED', `did-work gate refused: ${branch} has no commits beyond ${base}`);
  script('scope-gate', [ticket, ...gate, '--graph', graphDir]);
  script('comment-policy', ['check', ticket, ...gate, '--project-root', projectRoot, '--json']);
  script('role-artifact', ['validate', ...artifact]);
  fs.mkdirSync(dispatchStateDir(options), { recursive: true });
  const outDir = fs.mkdtempSync(path.join(dispatchStateDir(options), `publish-${ticket}-`));
  const bodyFile = path.join(outDir, 'pr-body.md');
  const evidenceFile = path.join(outDir, 'evidence.md');
  script('role-artifact', ['read', ...artifact, '--pr-body-out', bodyFile, '--evidence-out', evidenceFile]);
  if (row.primary_parent && base === row.epic) {
    script('base-merge', [ticket, ...gate, '--graph', graphDir]);
  }

  let title = `${ticket}: ${row.title}`;
  if (prHygiene.applies({ root })) {
    title = script('pr-hygiene', ['format', '--project-root', root, ...repoArgs, '--type', prHygiene.conventionalType(row.type),
      ...(row.jira ? ['--jira', row.jira] : []), '--subject', row.title]).trim();
    script('pr-hygiene', ['check', '--project-root', root, ...repoArgs, '--base', base, '--head', branch, '--title', title, '--body-file', bodyFile,
      ...(row.jira ? ['--jira', row.jira] : []), '--json']);
  } else if (fs.readFileSync(bodyFile, 'utf8').split('\n', 1)[0] !== `Ticket: ${ticket}`) {
    fail('PUBLISH_REFUSED', `the validated PR body does not start with the marker "Ticket: ${ticket}"`);
  }
  script('publish-gate', ['--worktree', worktree, '--head', 'HEAD', '--managed', '--branch', branch,
    '--ticket', ticket, '--base', base, '--project-root', projectRoot, '--graph', graphDir]);
  script('install-shipyard-git-hook', ['--worktree', worktree, '--project-root', projectRoot, '--graph', graphDir]);
  const labels = epicFlowBase(base, row, graph) ? [PDF_REVIEW_SKIP] : [];
  for (const label of labels) ensureLabel(step, label, PDF_REVIEW_SKIP_DESCRIPTION, repoArgs);
  step('push', 'git', ['push', '-u', 'origin', branch]);
  const url = step('gh pr create', 'gh', ['pr', 'create', '--base', base, '--head', branch, '--draft', '--title', title, '--body-file', bodyFile,
    ...labels.flatMap((label) => ['--label', label]), ...repoArgs]).trim();
  const number = Number((/\/pull\/(\d+)\s*$/.exec(url) || [])[1]);
  if (!number) fail('PUBLISH_REFUSED', `gh pr create returned no pull request number: ${url}`);
  try { recordPr({ graphDir, ticket, number, head: branch, repo: repository }); } catch (error) {
    fail('PUBLISH_REFUSED', `PR #${number} is already open; ledger not recorded: ${error.message}`);
  }
  return { ticket, pr: number, head: branch, base, url, evidence: evidenceFile };
}

function effectEnvironment(options = {}) {
  const env = { ...process.env, ...options.env, GH_HOST: 'github.com' };
  delete env.GH_REPO;
  if ([...GIT_SCOPE_KEYS, 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_NAMESPACE']
    .some(key => env[key])) fail('REPO_UNRESOLVED', 'ambient Git overrides would redirect the effect target');
  return env;
}

function effectStep(worktree, options, env) {
  return (file, args) => {
    try { return (options.run || options.read || execStep)(file, args, worktree, env).trim(); }
    catch (error) {
      const detail = `${error.stderr || ''}${error.stdout || ''}`.trim() || error.message;
      return fail('PUBLISH_REFUSED', `${file === process.execPath ? path.basename(args[0]) : file} refused: ${detail}`);
    }
  };
}

function effectJson(step, args) {
  const output = step('gh', args);
  try { return JSON.parse(output); }
  catch { fail('PR_UNVERIFIED', 'GitHub did not return a readable response'); }
}

function exactRemoteRef(step, branch) {
  const ref = canonicalRef(branch, 'remote branch');
  const output = step('git', ['ls-remote', '--refs', 'origin', ref]);
  if (!output) return null;
  const [oid, observed, extra] = output.split(/\s+/);
  if (!validOid(oid) || observed !== ref || extra !== undefined) fail('REF_UNVERIFIED', 'origin did not identify one exact ref');
  return oid;
}

function fullPullRequests(step, repo) {
  const output = step('gh', ['api', '--method', 'GET', `repos/${repo}/pulls`, '--raw-field', 'state=all',
    '--raw-field', 'per_page=100', '--raw-field', 'sort=created', '--raw-field', 'direction=asc', '--paginate', '--jq',
    'map({number,state,title,merged_at,merge_commit_sha,head:{ref:.head.ref,repo:{full_name:.head.repo.full_name}},base:{ref:.base.ref,repo:{full_name:.base.repo.full_name}},'
      + String.raw`body:(.body | if . == null then "" else . end | split("\n") | map(select(startswith("Ticket: ") or startswith("<!-- publication:") or startswith("<!-- integration-publication:"))) | join("\n"))}) | @json`]);
  let pages;
  try { pages = output.split(/\r?\n/).map(line => JSON.parse(line)); }
  catch { fail('PR_UNVERIFIED', 'GitHub did not return every pull request page as readable JSON'); }
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page))) {
    fail('PR_UNVERIFIED', 'the complete repository pull request listing is unavailable');
  }
  const rows = pages.flat();
  if (new Set(rows.map(pr => pr?.number)).size !== rows.length || rows.some(pr =>
    !Number.isSafeInteger(pr?.number) || pr.number <= 0 || !['open', 'closed'].includes(pr.state)
    || typeof pr.head?.ref !== 'string' || typeof pr.base?.ref !== 'string'
    || typeof pr.title !== 'string' || pr.body !== null && typeof pr.body !== 'string'
    || pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase())) {
    fail('PR_UNVERIFIED', 'the repository pull request listing has conflicting or incomplete identities');
  }
  return rows;
}

function livePullRequest(step, repo, number) {
  const pr = effectJson(step, ['api', `repos/${repo}/pulls/${number}`]);
  if (pr?.number !== number || pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()
      || !['open', 'closed'].includes(pr.state) || typeof pr.draft !== 'boolean'
      || !validOid(pr.head?.sha) || !validOid(pr.base?.sha)
      || typeof pr.head.ref !== 'string' || typeof pr.base.ref !== 'string'
      || typeof pr.html_url !== 'string' || pr.body !== null && typeof pr.body !== 'string') {
    fail('PR_UNVERIFIED', 'the live pull request has an incomplete repository, reference or revision identity');
  }
  return pr;
}

function checkPullRequest(pr, { repo, branch, head, base, baseOid }) {
  const url = 'https://github.com/' + repo + '/pull/' + pr.number;
  if (pr.state !== 'open' || pr.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()
      || pr.head.ref !== branch || pr.head.sha !== head || pr.base.ref !== base || pr.base.sha !== baseOid
      || pr.html_url.toLowerCase() !== url.toLowerCase()) {
    fail('PR_UNVERIFIED', 'the live PR is terminal or differs from the intended repository, head or base');
  }
  return pr;
}

function bindingReference(input, env) {
  const selector = input.binding;
  let reference = env.SHIPYARD_EPIC_BINDING;
  if (selector?.startsWith('{')) {
    if (reference) {
      try {
        const requested = JSON.parse(selector), current = JSON.parse(reference);
        if (['repository', 'graph_dir', 'phase', 'lease_id', 'epoch'].some(field => requested[field] !== current[field])) {
          fail('EPIC_OWNER_REQUIRED', 'the selected binding differs from the invoking epic owner');
        }
      } catch (error) { fail('EPIC_OWNER_REQUIRED', error.message); }
    }
    reference = selector;
  }
  let parsed;
  try { parsed = JSON.parse(reference); }
  catch { fail('EPIC_OWNER_REQUIRED', 'the effect requires a current epic binding'); }
  if (!object(parsed) || selector && !selector.startsWith('{') && selector !== parsed.lease_id) {
    fail('EPIC_OWNER_REQUIRED', 'the selected binding does not identify the invoking owner');
  }
  return parsed;
}

function stagedContext({ graphDir, phase, input, worktree, options }) {
  const env = effectEnvironment(options);
  const reference = bindingReference(input, env);
  if (reference.phase !== phase) fail('EPIC_OWNER_REQUIRED', 'the binding names a different phase');
  env.SHIPYARD_EPIC_BINDING = JSON.stringify(reference);
  const controller = createRunController();
  const owner = controller.attachEpic(graphDir, reference, { publication: true });
  const repo = epicAdmission.repositoryAndRoot(worktree, env);
  if (!repo.slug) fail('REPO_UNRESOLVED', 'pull request effects require a verified GitHub origin');
  return { graphDir, phase, reference, env, controller, owner, repo, worktree, options, step: effectStep(worktree, options, env) };
}

async function withStagedRunner(ctx, id, action, callback) {
  const { controller, owner } = ctx;
  const { claim, runner } = controller.acquireEffectRunner(owner, id, action);
  const view = (callback, mutate = false) => controller.withEffectRunner(owner, id, action, runner, callback, { mutate });
  const progress = () => runner ? view(entry => structuredClone(entry.progress || {})) : claim.progress || {};
  const write = (callback, mutate = false) => view((entry, context) => {
    entry.progress ??= {};
    return callback(entry.progress, context);
  }, mutate);
  const call = (file, args, { observe = false, readyPin, publicationPin, deadline } = {}) => {
    ctx.options.beforeEffect?.(file, args, ctx.worktree);
    if (ctx.options.run) {
      if (readyPin) verifyAggregateSubmission(readyPin, ctx.step, ctx.env);
      if (publicationPin) verifyPriorPublicationSubmission(ctx, publicationPin);
      view((entry, context) => {
        if (readyPin?.continuedReadiness) entry.progress.readiness_attempt_epoch = context.epoch;
      }, !observe);
      return ctx.step(file, args);
    }
    const operationDeadline = Number(ctx.env.SHIPYARD_ADMISSION_DEADLINE_MS);
    if (Number.isSafeInteger(operationDeadline) && operationDeadline > 0) {
      deadline = Math.min(deadline ?? Infinity, operationDeadline);
    }
    return runEffectCommand(file, args, { cwd: ctx.worktree, env: ctx.env, deadline,
      grant: { graphDir: ctx.graphDir, reference: ctx.reference, phase: ctx.phase, ticket: ctx.ticket, id, action, runner,
        observe, readyPin, publicationPin },
      authorize(group) {
        view(entry => { entry.runner.group = group; }, !observe);
      },
    }).catch(error => fail('PUBLISH_REFUSED', (error.stderr || error.message).trim()));
  };
  try { return await callback({ claim, progress, write, call, settled: !runner }); }
  finally { if (runner) controller.releaseEffectRunner(owner, id, action, runner); }
}

function reserveStaged(ctx, id, action, target, request) {
  const { controller, owner } = ctx;
  controller.reserveEffect(owner, { intentId: id, action, target, resumePrepared: true, ...request });
  controller.linkEffect(owner, id, { resumeReserved: true });
}

function publicationRecord(graphDir, reference, claim) {
  const record = createGraphRunStore(graphDir).read().epics[epicKey(reference)];
  const attempt = record?.checkpoint.recovery.admission?.attempts[claim];
  if (!attempt || attempt.kind !== 'successor' || !/^successor-[a-f0-9-]{36}$/.test(claim)) {
    fail('ATTEMPT_UNKNOWN', 'publication requires a durable successor dispatch');
  }
  return attempt;
}

function publicationAttempt(ctx, selector, ticket, row) {
  const attempt = publicationRecord(ctx.graphDir, ctx.reference, selector);
  if (attempt.ticket !== ticket || attempt.repository !== ctx.repo.repository || attempt.worktree !== ctx.worktree
      || attempt.checkout?.common !== ctx.repo.common || attempt.branch !== canonicalRef(row.branch, 'ticket branch')
      || !attempt.base || row.repo && row.repo.toLowerCase() !== ctx.repo.slug.toLowerCase()) {
    fail('ATTEMPT_UNKNOWN', 'the prepared claim does not bind this ticket, repository, branch and worktree');
  }
  return attempt;
}

function publicationScopePins({ graphDir, ticket, worktree, claim }) {
  const { row } = loadTicket(graphDir, ticket);
  const ctx = stagedContext({ graphDir, phase: phaseNumber(row.phase), input: {}, worktree: fs.realpathSync(worktree), options: {} });
  const attempt = publicationAttempt(ctx, claim, ticket, row);
  if (ctx.step('git', ['symbolic-ref', '--quiet', 'HEAD']) !== attempt.branch) {
    fail('ATTEMPT_UNKNOWN', 'the worktree no longer holds the prepared branch');
  }
  return attempt.base.inherited || {};
}

function reconcilePublication(argv, options) {
  const [ticket, ...flags] = argv;
  const input = exactFlags(flags, ['claim', 'graph-dir']);
  if (!/^T-\d+-\d+$/.test(ticket || '') || !input['graph-dir']) {
    fail('USAGE', 'publish-reconcile requires a ticket and graph directory, plus a claim for a protected publication');
  }
  const worktree = fs.realpathSync(options.cwd || process.cwd());
  const graphDir = resolveLaunchGraphDir({ worktree, explicitGraphDir: input['graph-dir'] });
  if (!input.claim) return legacyPublication({ ticket, graphDir, worktree, input, options, reconcileOnly: true });
  const reference = bindingReference(input, effectEnvironment(options));
  const attempt = publicationRecord(graphDir, reference, input.claim);
  return ticketPublication({ ticket, graphDir, worktree: attempt.worktree, input, options, reconcileOnly: true });
}

// @contract: a shallow clone cannot disprove ancestry, so GitHub decides what Git cannot.
function containedIn(step, repo, commit, tip) {
  if (commit === tip) return true;
  try { step('git', ['merge-base', '--is-ancestor', commit, tip]); return true; } catch {}
  let held = true;
  try { step('git', ['cat-file', '-e', tip + '^{commit}']); } catch { held = false; }
  if (held && String(step('git', ['rev-parse', '--is-shallow-repository'])).trim() === 'false') return false;
  let compared;
  try { compared = effectJson(step, ['api', `repos/${repo}/compare/${commit}...${tip}`]); }
  catch (error) {
    if (/\(HTTP 404\)/.test(error.message)) return false;
    throw error;
  }
  return ['ahead', 'identical'].includes(compared?.status) && compared.merge_base_commit?.sha === commit;
}

function landedParent(step, { graphDir, parent, board, planned, repo, base }) {
  const number = board?.pr_binding?.number || board?.pr || readLedger(graphDir).entries[parent]?.number;
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const pr = livePullRequest(step, repo, number);
  if (pr.merged !== true || pr.base.ref !== base || pr.head.ref !== (board?.pr_binding?.branch || board?.pr_branch || planned)
      || pr.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) return null;
  return { head: pr.head.sha, landing: pr.merge_commit_sha };
}

function verifiedTicketBase(ctx, ticket, knownRow, attempt) {
  const { graphDir, owner, controller, step } = ctx;
  const { readPublished, matchesPublicationHead } = require('./wait-events.cjs');
  const store = createGraphRunStore(graphDir);
  const before = store.read().publication_head;
  const published = readPublished({ graphDir });
  if (!published.ok || !published.observation.admission || !matchesPublicationHead(graphDir, before)
      || digest(store.read().publication_head) !== digest(before)) {
    fail('BASE_UNVERIFIED', 'the current board has no coherent committed admission publication');
  }
  const { graph, row } = loadTicket(graphDir, ticket);
  const state = published.state;
  if (digest(row) !== digest(knownRow) || phaseNumber(row.phase) !== ctx.phase) {
    fail('BASE_UNVERIFIED', 'the ticket graph changed during publication');
  }
  const parent = state[row.primary_parent];
  const handoff = parent?.status === 'merged' ? controller.readMergeHandoff(owner, row.primary_parent, ticket, { publication: true }) : null;
  const handoffDigest = handoff ? digest(handoff) : null;
  if (parent?.status === 'merged' && (!handoff || attempt.base.handoff_digest && handoffDigest !== attempt.base.handoff_digest)) {
    fail('BASE_UNVERIFIED', 'the merged primary parent has no matching handoff');
  }
  if (handoff) {
    const carrier = Object.entries(graph.tickets).find(([id, candidate]) => phaseNumber(candidate.phase) === ctx.phase
      && (candidate.repo ?? null) === (row.repo ?? null) && state[id]?.status === 'pr-open'
      && (state[id].pr_branch || candidate.branch) === handoff.target);
    if (carrier) {
      const [id] = carrier;
      const board = state[id];
      if (!verifiesPrBinding(board, id, ctx.repo.slug)) fail('BASE_UNVERIFIED', 'the stack carrier lacks a verified PR');
      handoff.carrier = { ticket: id, number: board.pr, branch: board.pr_binding.branch, headOid: board.head_sha, base: board.pr_base };
    }
  }
  const selected = resolveTicketBase({ ticket, requestedBase: row.pr_base, graph, state, graphDir, strict: true,
    authority: { graphDir, ticket, repo: ctx.repo.slug, handoff }, git: {
      resolveRef: ref => step('git', ['rev-parse', '--verify', ref + '^{commit}']),
      isAncestor: (from, to) => {
        try { step('git', ['merge-base', '--is-ancestor', from, to]); return true; }
        catch { return false; }
      },
    },
  });
  const subject = selected.proof?.kind === 'stack-landing' ? selected.proof.carrier : selected.proof;
  if (subject) {
    const board = state[subject.ticket];
    checkPullRequest(livePullRequest(step, ctx.repo.slug, subject.number), { repo: ctx.repo.slug,
      branch: subject.branch, head: board.head_sha, base: board.pr_base, baseOid: board.pr_base_sha });
  } else if (handoff) {
    const parentPr = livePullRequest(step, ctx.repo.slug, handoff.parent.number);
    if (parentPr.state !== 'closed' || parentPr.merged !== true || parentPr.merge_commit_sha !== handoff.landingOid
        || parentPr.head.repo?.full_name?.toLowerCase() !== ctx.repo.slug.toLowerCase()
        || parentPr.head.ref !== handoff.parent.branch || parentPr.head.sha !== handoff.parent.headOid
        || parentPr.base.ref !== handoff.target) fail('BASE_UNVERIFIED', 'the live merged parent contradicts its handoff');
    step('git', ['merge-base', '--is-ancestor', handoff.landingOid, selected.oid]);
  }
  const original = attempt.base;
  const parentProof = original.proof;
  const unchanged = selected.base === original.base && selected.ref === original.ref && selected.oid === original.oid;
  const fromMergedParent = handoff && selected.base === row.epic && handoff.target === row.epic
    && parentProof?.kind === 'open-parent' && parentProof.ticket === row.primary_parent
    && parentProof.number === handoff.parent.number && parentProof.branch === handoff.parent.branch
    && original.base === handoff.parent.branch
    && containedIn(step, ctx.repo.slug, original.oid, handoff.parent.headOid);
  if (!unchanged && !fromMergedParent || state[ticket]?.base_oid !== selected.oid
      || exactRemoteRef(step, selected.base) !== selected.oid) {
    fail('BASE_MOVED', 'the current base differs from the prepared base and its verified parent handoff');
  }
  return { ...selected, handoffDigest };
}

function completedPublishDispatch(attempt, worktree, input, options) {
  if (!/^dd-[A-Za-z0-9-]+$/.test(attempt.dispatch_id || '') || !attempt.detached_pid || attempt.dispatched !== 'linked'
      || effectProcessPresent(-attempt.detached_pid)) fail('ATTEMPT_UNKNOWN', 'the bound executor is missing or still has a live process group');
  const launch = readRecord(dispatchStateDir(options), attempt.dispatch_id);
  const status = statusOnce(attempt.dispatch_id, options);
  const result = Array.isArray(status.result) ? status.result.filter(row => row?.id === attempt.ticket || row?.ticket === attempt.ticket) : [status.result];
  const [value] = result;
  const artifact = value?.artifact || value;
  const receipt = value?.boundary_dispatch_id || value?.dispatch_id || value?.receipt?.dispatch_id || status.boundary_dispatch_id;
  if (launch?.role !== 'executor' || launch.attempt !== attempt.attempt || launch.pid !== attempt.detached_pid
      || launch.graph_dir !== options.graphDir || launch.ticket !== attempt.ticket || status.status !== 'exited-ok'
      || result.length !== 1 || !value || receipt !== input['dispatch-id']
      || status.boundary_store !== input['boundary-store'] || artifact?.artifact_digest !== input['artifact-digest']
      || path.resolve(worktree, artifact?.artifact_ref || '') !== path.resolve(worktree, input.artifact)) {
    fail('ATTEMPT_UNKNOWN', 'the completed executor dispatch does not bind this artifact and receipt');
  }
  return { launch, artifact, result: value };
}

function priorEpochPublication(ctx, attempt, input, completed) {
  const { graphDir, controller, owner } = ctx;
  const { local, claim } = controller.readEffect(owner, attempt.attempt);
  const native = attempt.native_dispatch;
  if (!Number.isSafeInteger(attempt.epoch) || attempt.epoch < 0 || attempt.epoch >= owner.epoch
      || attempt.status !== 'settled' || native?.quiescent !== true || native.spawn_started !== true
      || !/^[a-f0-9]{64}$/.test(native.receipt_digest || '') || native.result_digest !== digest(completed.artifact)
      || completed.launch.runtime !== 'codex' || completed.result.status !== 'committed'
      || native.dispatch_id !== input['dispatch-id']
      || native.receipt_store !== input['boundary-store']
      || claim?.status !== 'settled' || claim.intent_id !== attempt.attempt || claim.epoch !== attempt.epoch
      || claim.fingerprint !== attempt.fingerprint || digest(claim) !== digest(local)
      || claim.settlement?.disposition !== 'applied' || claim.settlement.evidence?.receipt_digest !== native.receipt_digest) {
    fail('ATTEMPT_UNKNOWN', 'prior-epoch publication requires a positively settled executor receipt');
  }
  const { observeNativeDisposition, createDurableRecorder } = require('./dispatch-boundary.cjs');
  const proven = observeNativeDisposition(attempt, graphDir);
  const record = createDurableRecorder(native.receipt_store).getVerifiedRecord(native.dispatch_id);
  if (proven?.disposition !== 'applied' || proven.receipt_digest !== native.receipt_digest
      || record?.epic?.controller_dispatch_id !== attempt.dispatch_id
      || record.epic.runtime !== 'codex' || record.epic.role !== 'executor'
      || record.dispatch_id !== native.dispatch_id || record.receipt?.dispatch_id !== native.dispatch_id
      || record.receipt.runtime !== 'codex' || record.receipt.role !== 'executor' || record.receipt.compliance !== 'verified') {
    fail('ATTEMPT_UNKNOWN', 'the original executor receipt or process group could not be verified');
  }
  return { epoch: attempt.epoch, receipt_digest: native.receipt_digest, plan_digest: attempt.plan };
}

function verifyPriorPublicationSubmission(ctx, { id, stage, source, stateDir }) {
  const { graphDir, worktree, controller, owner, repo, step, env } = ctx;
  const { claim } = controller.readEffect(owner, id);
  const details = claim?.operation.details;
  if (claim?.status !== 'linked' || claim.operation.action !== 'ticket-publish' || !details?.predecessor_receipt
      || details.worktree !== worktree || details.common !== repo.common || details.repository !== repo.repository
      || claim.progress?.head !== details.initial_head
      || (stage === 'push' ? claim.progress?.push?.previous !== source : claim.progress?.create?.state !== 'running')) {
    fail('EFFECT_HELD', 'the recovered artifact has no matching publication stage');
  }
  const { row } = loadTicket(graphDir, details.ticket);
  const attempt = publicationAttempt(ctx, details.attempt, details.ticket, row);
  const input = { 'dispatch-id': details.dispatch_id, 'boundary-store': details.boundary_store,
    artifact: details.artifact, 'artifact-digest': details.artifact_digest };
  const completed = completedPublishDispatch(attempt, worktree, input, { graphDir, stateDir });
  const proof = priorEpochPublication({ graphDir, controller, owner }, attempt, input, completed);
  const base = verifiedTicketBase(ctx, details.ticket, row, attempt);
  const { currentHead, requireClean } = publicationCheckout(worktree, repo, details.initial_ref, step);
  requireClean(details.initial_head);
  const recorder = require('./dispatch-boundary.cjs').createDurableRecorder(details.boundary_store);
  const artifact = require('./role-artifact.cjs').validate({ role: 'executor', ticket: details.ticket, worktreePath: worktree,
    base: details.artifact_base, expectedBaseCommit: details.artifact_base_oid, planPath: details.plan_path,
    recorder, dispatchId: details.dispatch_id, artifactPath: details.artifact, artifactDigest: details.artifact_digest, env });
  if (digest(proof) !== digest(details.predecessor_receipt) || base.oid !== details.base_oid || base.base !== details.base
      || base.handoffDigest !== details.handoff_digest || artifact.head !== details.initial_head
      || artifact.envelope?.blocking_count !== 0 || artifact.artifact_digest !== details.artifact_digest
      || crypto.createHash('sha256').update(fs.readFileSync(details.plan_path)).digest('hex') !== proof.plan_digest
      || matchingTicketPull(ctx, details, details.initial_head) || exactRemoteRef(step, details.branch) !== source
      || exactRemoteRef(step, details.base) !== details.base_oid || currentHead() !== details.initial_head) {
    fail('EFFECT_HELD', 'the original publication artifact or target changed before submission');
  }
}

function verifyPublicationSubmission(grant, cwd) {
  const ctx = stagedContext({ graphDir: grant.graphDir, phase: grant.phase, input: { binding: JSON.stringify(grant.reference) },
    worktree: fs.realpathSync(cwd), options: {} });
  verifyPriorPublicationSubmission(ctx, grant.publicationPin);
}

function readBoundPublishArtifact(details, current, step, script, bodyFile, evidenceFile) {
  const { ticket, artifact_base, artifact_base_oid, worktree, artifact, boundary_store, dispatch_id, artifact_digest, plan_path } = details;
  const flags = ['--role', 'executor', '--ticket', ticket, '--worktree', worktree, '--base', artifact_base,
    '--expected-base-commit', artifact_base_oid,
    '--boundary-store', boundary_store, '--dispatch-id', dispatch_id, '--artifact', artifact, '--artifact-digest', artifact_digest,
    ...(plan_path ? ['--plan-path', plan_path] : [])];
  if (current === details.initial_head && artifact_base === details.base && artifact_base_oid === details.base_oid) {
    const validated = JSON.parse(script('role-artifact', ['validate', ...flags]));
    if (validated.head !== current || validated.manifest?.base_commit !== artifact_base_oid
        || validated.envelope?.blocking_count !== 0 || validated.artifact_digest !== artifact_digest) {
      fail('ARTIFACT_IDENTITY_MISMATCH', 'the validated artifact does not bind the publish input');
    }
    script('role-artifact', ['read', ...flags, '--pr-body-out', bodyFile, '--evidence-out', evidenceFile]);
    return;
  }
  const roleArtifact = require('./role-artifact.cjs');
  const family = path.join(roleArtifact.ARTIFACT_ARCHIVE_DIR, crypto.createHash('sha256').update(dispatch_id).digest('hex'));
  const pins = roleArtifact.authenticatedArchivePins(worktree);
  const read = name => {
    const pin = pins.find(pin => pin.path === path.join(family, name));
    if (!pin) fail('ARTIFACT_IDENTITY_MISMATCH', 'the original authenticated executor archive is missing');
    const bytes = fs.readFileSync(path.join(worktree, pin.path));
    if (bytes.length !== pin.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== pin.sha256) {
      fail('ARTIFACT_IDENTITY_MISMATCH', 'the original executor archive changed during recovery');
    }
    return bytes;
  };
  const manifestBytes = read(roleArtifact.MANIFEST_NAME);
  const manifest = JSON.parse(manifestBytes);
  if (crypto.createHash('sha256').update(manifestBytes).digest('hex') !== artifact_digest
      || manifest.dispatch_id !== dispatch_id || manifest.head !== details.initial_head || manifest.base_commit !== artifact_base_oid
      || manifest.role !== 'executor' || manifest.ticket !== ticket || manifest.worktree !== worktree
      || manifest.repository_identity !== details.common || manifest.envelope?.outcome !== 'committed'
      || manifest.envelope?.blocking_count !== 0
      || step('git', ['rev-parse', '--verify', manifest.head + '^{tree}']) !== manifest.head_tree
      || step('git', ['rev-parse', '--verify', manifest.base_commit + '^{tree}']) !== manifest.base_tree) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'the archived executor artifact is not the bound original');
  }
  fs.writeFileSync(bodyFile, read(roleArtifact.PR_BODY_NAME));
  fs.writeFileSync(evidenceFile, read(roleArtifact.EVIDENCE_NAME));
}

function sealedManifest(worktree, { dispatch_id: dispatchId, artifact_digest: artifactDigest }) {
  const roleArtifact = require('./role-artifact.cjs');
  const member = path.join(roleArtifact.ARTIFACT_ARCHIVE_DIR, crypto.createHash('sha256').update(dispatchId).digest('hex'),
    roleArtifact.MANIFEST_NAME);
  const pin = roleArtifact.authenticatedArchivePins(worktree).find(entry => entry.path === member);
  if (!pin) return null;
  if (pin.sha256 !== artifactDigest) fail('ARTIFACT_IDENTITY_MISMATCH', 'the sealed manifest has another artifact digest');
  return JSON.parse(fs.readFileSync(path.join(worktree, pin.path)));
}

function requireSealedInputs(details, sealed) {
  const { worktree, artifact, artifact_digest: artifactDigest, boundary_store: store, dispatch_id: dispatchId } = details;
  let bound = false;
  try {
    bound = isInsidePath(worktree, fs.realpathSync(artifact)) && fs.lstatSync(artifact).isFile()
      && crypto.createHash('sha256').update(fs.readFileSync(artifact)).digest('hex') === artifactDigest;
  } catch {}
  if (!bound) fail('ARTIFACT_IDENTITY_MISMATCH', 'the artifact path does not hold the sealed manifest');
  const root = store && path.resolve(worktree, store);
  const receipt = root && fs.existsSync(root)
    ? require('./dispatch-boundary.cjs').createDurableRecorder(root).getVerifiedRecord(dispatchId)?.receipt : null;
  if (receipt?.dispatch_id !== dispatchId || receipt.role !== 'executor' || receipt.compliance !== 'verified'
      || receipt.launch_id !== sealed.producer_launch || receipt.policy_hash !== sealed.policy_hash) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'the boundary store does not hold the receipt of the sealed artifact');
  }
}

function matchingTicketPull(ctx, details, head) {
  const { repo, step, graphDir } = ctx;
  const { ticket, branch, marker, base, base_oid: baseOid } = details;
  const ledger = readLedger(graphDir).entries[ticket];
  const board = loadTicket(graphDir, ticket).state[ticket];
  const observed = board?.pr_binding?.number || board?.pr;
  if (ledger && (ledger.head !== branch || ledger.repo?.toLowerCase() !== repo.slug.toLowerCase())) {
    fail('PR_UNVERIFIED', 'the ticket ledger names a different head or repository');
  }
  const rows = fullPullRequests(step, repo.slug).filter(row =>
    row.number === ledger?.number || row.number === details.known_pr || row.number === observed
    || row.head.ref === branch || row.body?.split('\n').includes(marker)
    || row.body?.split('\n', 1)[0] === `Ticket: ${ticket}`
    || row.head.ref.startsWith(`ticket/${ticket}-`)
    || row.title.startsWith(`${ticket}:`) || row.title.startsWith(`[${ticket}]`));
  if (rows.length > 1 || (ledger || details.known_pr || observed) && !rows.length) {
    fail('PR_UNVERIFIED', 'ticket PR lineage is ambiguous or a recorded PR is missing');
  }
  if (!rows.length) return null;
  const pr = livePullRequest(step, repo.slug, rows[0].number);
  checkPullRequest(pr, { repo: repo.slug, branch, head, base, baseOid });
  if ((pr.body || '').split('\n').filter(line => line === marker).length !== 1
      || ledger && ledger.number !== pr.number || details.known_pr && details.known_pr !== pr.number
      || observed && observed !== pr.number) {
    fail('PR_UNVERIFIED', 'the live PR is missing the unique marker from this publication');
  }
  return pr;
}

function matchingLedger(graphDir, details, pr) {
  const row = readLedger(graphDir).entries[details.ticket];
  if (row && (row.number !== pr || row.head !== details.branch || row.repo?.toLowerCase() !== details.repo.toLowerCase())) {
    fail('PR_UNVERIFIED', 'the ticket ledger conflicts with the exact pull request');
  }
  return Boolean(row);
}

function publicationCheckout(worktree, repo, ref, step) {
  const currentHead = () => {
    const observed = step('git', ['symbolic-ref', 'HEAD']);
    const oid = step('git', ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (observed !== ref || !validOid(oid)) fail('WORKTREE_CHANGED', 'the ticket worktree branch or head changed');
    return oid;
  };
  const requireClean = head => {
    const dirty = step('git', ['status', '--porcelain', '-z', '--untracked-files=all']).split('\0').filter(Boolean)
      .some(entry => !entry.startsWith('?? ') || !isDevelopmentArtifact(entry.slice(3)));
    if (fs.realpathSync(worktree) !== worktree || repositoryIdentity(worktree) !== repo.common || currentHead() !== head || dirty) {
      fail('WORKTREE_CHANGED', 'the worktree is dirty, moved or does not have the recorded head');
    }
    const gitPath = name => path.resolve(worktree, step('git', ['rev-parse', '--git-path', name]));
    if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(name => fs.existsSync(gitPath(name)))) {
      fail('WORKTREE_CHANGED', 'a local Git operation is unresolved');
    }
  };
  return { currentHead, requireClean };
}

function legacyPublication({ ticket, graphDir, worktree, input, options, reconcileOnly = false }) {
  const { row, graph, state } = loadTicket(graphDir, ticket);
  const board = state[ticket] || {};
  const phase = phaseNumber(row.phase);
  const controller = createRunController();
  const owner = bindEpic({ graphDir, phase, membership: [ticket] });
  const action = 'legacy-publish';
  const id = action + '-' + digest(ticket);
  const previous = controller.readEffect(owner, id).claim;
  if (reconcileOnly) {
    if (!previous) fail('EFFECT_NOT_FOUND', 'the ticket has no legacy publication intent to reconcile');
    worktree = fs.realpathSync(previous.operation.details.worktree);
  }
  if (!legacyPublishAllowed(graphDir, ticket, row, worktree)) {
    fail('EPIC_OWNER_REQUIRED', 'the protected publish target requires its current epic owner and bound claim');
  }
  const env = effectEnvironment(options);
  delete env.SHIPYARD_EPIC_BINDING;
  const repo = epicAdmission.repositoryAndRoot(worktree, env);
  if (!repo.slug || [row.repo, board.repo].some(value => value && value.toLowerCase() !== repo.slug.toLowerCase())) {
    fail('REPO_UNRESOLVED', 'legacy publish requires the verified execution origin and repository selector to agree');
  }
  if (board.repo && (!board.repo_resolution?.repository_root
      || repositoryIdentity(board.repo_resolution.repository_root) !== repo.common)) {
    fail('REPO_UNRESOLVED', 'the legacy publish checkout differs from the resolved ticket repository');
  }
  const base = board.base;
  if (!base) fail('BASE_UNRESOLVED', 'the ticket has no live base on the delivery board');
  const branch = row.branch;
  const initialRef = canonicalRef(branch, 'ticket branch');
  const baseRef = 'refs/remotes/origin/' + canonicalRef(base, 'ticket base').slice('refs/heads/'.length);
  const fallback = Boolean(row.primary_parent && row.epic === base);
  const step = effectStep(worktree, options, env);
  const ctx = { graphDir, phase, ticket, env, controller, owner, repo, worktree, options, step };
  const projectRoot = path.resolve(graphDir, '..', '..');
  const planPath = row.plan || row.file ? path.resolve(projectRoot, row.plan || row.file) : null;
  const request = { dispatch_id: input['dispatch-id'], boundary_store: input['boundary-store'],
    artifact: input.artifact && path.resolve(worktree, input.artifact), artifact_digest: input['artifact-digest'] };
  const baseOid = previous ? previous.operation.details.base_oid : exactRemoteRef(step, base);
  const graphPin = previous ? previous.operation.details.graph_digest : digest(row);
  const boardRepo = value => digest([value?.repo || null, value?.repo_resolution?.repository_root || null]);
  const checkBase = () => {
    const current = loadTicket(graphDir, ticket);
    const liveBoard = current.state[ticket];
    if (digest(current.row) !== graphPin || liveBoard?.base !== base || boardRepo(liveBoard) !== boardRepo(board)
        || liveBoard.base_oid != null && liveBoard.base_oid !== baseOid
        || digest(epicAdmission.repositoryAndRoot(worktree, env)) !== digest(repo)
        || !legacyPublishAllowed(graphDir, ticket, row, worktree)
        || !baseOid || exactRemoteRef(step, base) !== baseOid) {
      fail('BASE_MOVED', 'the legacy publication checkout or verified base changed');
    }
  };
  const { currentHead, requireClean } = publicationCheckout(worktree, repo, initialRef, step);
  checkBase();
  const details = previous?.operation.details || {
    ticket, graph_dir: graphDir, phase, repository: repo.repository, common: repo.common, repo: repo.slug,
    worktree, branch, base, base_oid: baseOid, base_ref: baseRef, fallback, known_pr: null, graph_digest: graphPin,
    initial_head: currentHead(), initial_ref: initialRef, artifact_base: base, artifact_base_oid: baseOid,
    marker: '<!-- publication:' + digest([id, request.dispatch_id, request.artifact_digest]) + ' -->',
    plan_path: planPath, ...request,
  };
  if (details.ticket !== ticket || details.worktree !== worktree || details.common !== repo.common
      || details.repository !== repo.repository || details.initial_ref !== initialRef || details.base !== base
      || details.fallback !== fallback || details.plan_path !== planPath
      || !reconcileOnly && Object.entries(request).some(([key, value]) => details[key] !== value)) {
    fail('EFFECT_HELD', 'the legacy publish request conflicts with the original reservation');
  }
  const script = (name, args) => step(process.execPath, [path.join(__dirname, `${name}.cjs`), ...args]);
  const gate = ['--worktree', worktree, '--base', base];
  const runLocalGates = (oid = baseOid) => {
    if (!step('git', ['log', '--oneline', `${oid}..HEAD`])) fail('PUBLISH_REFUSED', 'the ticket has no commits beyond its base');
    script('scope-gate', [ticket, '--worktree', worktree, '--base', oid, '--graph', graphDir]);
    script('comment-policy', ['check', ticket, '--worktree', worktree, '--base', oid,
      '--head', currentHead(), '--project-root', projectRoot, '--json']);
  };
  const isAncestor = (from, to) => {
    try { step('git', ['merge-base', '--is-ancestor', from, to]); return true; }
    catch { return false; }
  };
  const fromLandedParent = sealed => {
    const parent = landedParent(step, { graphDir, parent: row.primary_parent, board: state[row.primary_parent],
      planned: graph.tickets[row.primary_parent]?.branch, repo: repo.slug, base });
    if (!parent || !validOid(parent.landing) || !isAncestor(parent.landing, baseOid)) return false;
    const before = step('git', ['rev-parse', '--verify', parent.landing + '^1^{commit}']);
    return !containedIn(step, repo.slug, sealed, before) && containedIn(step, repo.slug, sealed, parent.head);
  };
  // @contract: an unproven sealed base goes on only to leave a conflict in the child's own changes for a person.
  const leavesConflict = sealed => {
    const merged = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '-z', details.initial_head, baseOid],
      { cwd: worktree, env, encoding: 'utf8', timeout: 120000 });
    if (merged.status !== 1 || isAncestor(sealed, baseOid)) return false;
    const own = step('git', ['diff', '--no-renames', '--name-only', '-z', sealed, details.initial_head]).split('\0');
    const paths = merged.stdout.split('\0').slice(1);
    return paths.slice(0, paths.indexOf('')).some(name => own.includes(name));
  };
  // @contract: a claimless fallback binds its sealed base; one other than the publication base must be under the head.
  const bindSealedBase = () => {
    const sealed = fallback ? sealedManifest(worktree, details) : null;
    if (!sealed || sealed.base_commit === baseOid) return;
    if (!isAncestor(sealed.base_commit, details.initial_head)) {
      fail('ARTIFACT_IDENTITY_MISMATCH', 'the sealed base is not an ancestor of the ticket head');
    }
    requireSealedInputs(details, sealed);
    if (!fromLandedParent(sealed.base_commit) && !leavesConflict(sealed.base_commit)) {
      fail('STALE_ARTIFACT', 'artifact base commit differs from the publication base and is not proven part of the merged parent');
    }
    Object.assign(details, { artifact_base: sealed.base, artifact_base_oid: sealed.base_commit });
  };
  fs.mkdirSync(dispatchStateDir(options), { recursive: true, mode: 0o700 });
  const outDir = fs.mkdtempSync(path.join(dispatchStateDir(options), `publish-${ticket}-`));
  const bodyFile = path.join(outDir, 'pr-body.md'), evidenceFile = path.join(outDir, 'evidence.md');
  if (!previous) {
    requireClean(details.initial_head);
    matchingTicketPull(ctx, details, details.initial_head);
    bindSealedBase();
    runLocalGates(details.artifact_base_oid);
    readBoundPublishArtifact(details, details.initial_head, step, script, bodyFile, evidenceFile);
    controller.reserveEffect(owner, { intentId: id, action, head: details.initial_head, base: baseOid, details,
      target: bindEffectTarget({ worktree, ticket, branch, managedWorktree: worktree }) });
  }
  return withStagedRunner(ctx, id, action, runner => advanceTicketPublication({
    ctx, runner, id, details, graph, row, checkBase, currentHead, requireClean, runLocalGates, gate, script,
    bodyFile, evidenceFile, projectRoot, reconcileOnly,
  }));
}

function ticketPublication({ ticket, graphDir, worktree, input, options, reconcileOnly = false }) {
  const { row, graph, state } = loadTicket(graphDir, ticket);
  const phase = phaseNumber(row.phase);
  const ctx = stagedContext({ graphDir, phase, input, worktree: fs.realpathSync(worktree), options });
  const { step, repo, controller, owner } = ctx;
  const attempt = publicationAttempt(ctx, input.claim, ticket, row);
  const action = 'ticket-publish';
  const id = 'publish-' + input.claim;
  const previous = controller.readEffect(owner, id);
  const pinned = previous.local?.operation.details;
  if (previous.claim && !pinned) fail('EFFECT_HELD', 'the publication journal is missing its matching local intent');
  const board = state[ticket] || {};
  if (board.repo && board.repo.toLowerCase() !== repo.slug.toLowerCase()) {
    fail('ATTEMPT_UNKNOWN', 'the prepared claim does not bind this ticket, repository, branch and worktree');
  }
  const branch = row.branch;
  const { currentHead, requireClean } = publicationCheckout(ctx.worktree, repo, attempt.branch, step);
  const knownPr = pinned ? pinned.known_pr : board.pr_binding?.number || board.pr || null;
  if (knownPr !== null && (!Number.isSafeInteger(knownPr) || knownPr < 1)) fail('PR_UNVERIFIED', 'the ticket PR number is malformed');
  const target = bindEffectTarget({ worktree: ctx.worktree, ticket, branch, managedWorktree: ctx.worktree,
    ...(knownPr ? { pr: knownPr } : {}) });
  if (!pinned && reconcileOnly) fail('EFFECT_NOT_FOUND', 'the ticket has no publication intent to reconcile');
  const projectRoot = path.resolve(graphDir, '..', '..');
  const planPath = row.plan || row.file ? path.resolve(projectRoot, row.plan || row.file) : null;
  let expected = pinned ? { base: pinned.base, ref: pinned.base_ref, oid: pinned.base_oid, handoffDigest: pinned.handoff_digest } : null;
  const checkBase = () => {
    if (!planPath || !isInsidePath(projectRoot, planPath) || fs.realpathSync(planPath) !== planPath
        || crypto.createHash('sha256').update(fs.readFileSync(planPath)).digest('hex') !== attempt.plan) {
      fail('CANDIDATE_CHANGED', 'the canonical PLAN differs from the prepared dispatch');
    }
    const current = verifiedTicketBase(ctx, ticket, row, attempt);
    if (expected && (current.base !== expected.base || current.ref !== expected.ref
        || current.oid !== expected.oid || current.handoffDigest !== expected.handoffDigest)) {
      fail('BASE_MOVED', 'the authorized base or parent handoff changed after reserving publication');
    }
    return current;
  };
  const selected = checkBase();
  expected ??= selected;
  const base = selected.base;
  const fallback = Boolean(row.primary_parent && row.epic === base);
  const scope = controller.assertTargetOwner(owner, bindEffectTarget({ worktree: ctx.worktree, ticket, branch,
    relatedBranches: [base, attempt.base.base], ...(knownPr ? { pr: knownPr } : {}) }));
  const script = (name, args) => step(process.execPath, [path.join(__dirname, `${name}.cjs`), ...args]);
  const gate = ['--worktree', ctx.worktree, '--base', base];
  const runLocalGates = (oid = selected.oid) => {
    if (!step('git', ['log', '--oneline', `${oid}..HEAD`])) fail('PUBLISH_REFUSED', 'the ticket has no commits beyond its base');
    script('scope-gate', [ticket, '--worktree', ctx.worktree, '--base', oid, '--graph', graphDir, '--claim', input.claim]);
    script('comment-policy', ['check', ticket, '--worktree', ctx.worktree, '--base', oid,
      '--head', currentHead(), '--project-root', projectRoot, '--json']);
  };
  fs.mkdirSync(dispatchStateDir(options), { recursive: true, mode: 0o700 });
  const outDir = fs.mkdtempSync(path.join(dispatchStateDir(options), `publish-${ticket}-`));
  const bodyFile = path.join(outDir, 'pr-body.md'), evidenceFile = path.join(outDir, 'evidence.md');
  let details = pinned;
  if (!details) {
    if (scope.mode !== 'active' || !['native', 'settled'].includes(attempt.status)) {
      fail('ATTEMPT_UNKNOWN', 'a new publication requires an active owner and a completed dispatch');
    }
    checkBase();
    const head = currentHead();
    requireClean(head);
    if (!validOid(attempt.head)) fail('ATTEMPT_UNKNOWN', 'the prepared dispatch has no original head');
    step('git', ['merge-base', '--is-ancestor', attempt.head, head]);
    const completed = completedPublishDispatch(attempt, ctx.worktree, input, { ...options, graphDir });
    const recovered = attempt.epoch === owner.epoch ? null : priorEpochPublication(ctx, attempt, input, completed);
    if (recovered && (selected.base !== attempt.base.base || selected.oid !== attempt.base.oid)) {
      fail('BASE_MOVED', 'the original recovered artifact requires its exact prepared base');
    }
    details = {
      ticket, graph_dir: graphDir, phase, repository: repo.repository, common: repo.common, repo: repo.slug,
      worktree: ctx.worktree, branch, base, base_oid: selected.oid, base_ref: selected.ref, handoff_digest: selected.handoffDigest,
      artifact_base: attempt.base.base, artifact_base_oid: attempt.base.oid,
      known_pr: knownPr, marker: `<!-- publication:${crypto.randomUUID()} -->`, fallback,
      attempt: input.claim, initial_head: head, initial_ref: attempt.branch, owner_epoch: owner.epoch,
      boundary_store: input['boundary-store'], dispatch_id: input['dispatch-id'],
      artifact: path.resolve(ctx.worktree, input.artifact), artifact_digest: input['artifact-digest'],
      plan_path: planPath,
      ...(recovered && { predecessor_receipt: recovered }),
    };
    runLocalGates(attempt.base.oid);
    readBoundPublishArtifact(details, head, step, script, bodyFile, evidenceFile);
    if (recovered && knownPr) fail('PR_UNVERIFIED', 'an existing ticket PR prevents first publication of the recovered artifact');
    if (recovered) {
      if (matchingTicketPull(ctx, details, head)) fail('PR_UNVERIFIED', 'a pull request already exists for the recovered artifact');
      requireClean(head);
      checkBase();
    }
    // @contract: the locked reservation picks the winner if two completed callers propose the same attempt concurrently.
    const existing = controller.readEffect(owner, id);
    if (existing.local) return ticketPublication({ ticket, graphDir, worktree, input, options, reconcileOnly });
    if (existing.claim) fail('EFFECT_HELD', 'the publication journal is missing its matching local intent');
  } else if (details.ticket !== ticket || details.attempt !== input.claim || details.worktree !== ctx.worktree
      || details.common !== repo.common || details.initial_ref !== attempt.branch || details.base !== base || details.fallback !== fallback
      || details.plan_path !== planPath
      || !reconcileOnly && (details.dispatch_id !== input['dispatch-id'] || details.boundary_store !== input['boundary-store']
        || details.artifact !== path.resolve(ctx.worktree, input.artifact) || details.artifact_digest !== input['artifact-digest'])) {
    fail('EFFECT_HELD', 'the publish request conflicts with the outstanding intent');
  }
  if (!previous.claim && scope.mode !== 'active') fail('EFFECT_HELD', 'the epic is draining and can only reconcile linked effects');
  if (previous.claim) {
    if (previous.claim.status !== 'settled') controller.linkEffect(owner, id, { resumeReserved: true });
  } else {
    reserveStaged(ctx, id, action, target, { head: details.initial_head, base: details.base_oid, details, successor: input.claim });
  }
  return withStagedRunner(ctx, id, action, runner => advanceTicketPublication({
    ctx, runner, id, details, graph, row, checkBase, currentHead, requireClean, runLocalGates, gate, script,
    bodyFile, evidenceFile, projectRoot, reconcileOnly,
  }));
}

function recordPublishedPr(graphDir, details, pr, writeRecord) {
  if (writeRecord) return writeRecord({ graphDir, ticket: details.ticket, number: pr, head: details.branch, repo: details.repo });
  const { lockDirFor, withLock, writeAtomic } = require('./lock.cjs');
  const { STORE_NAME } = require('./pr-ledger.cjs');
  return withLock(lockDirFor(path.resolve(graphDir, '..', '..')), 'pr-ledger', () => {
    if (matchingLedger(graphDir, details, pr)) return;
    const ledger = readLedger(graphDir);
    ledger.entries[details.ticket] = { number: pr, head: details.branch, repo: details.repo, created_at: new Date().toISOString() };
    writeAtomic(path.join(graphDir, STORE_NAME), JSON.stringify(ledger, null, 2) + '\n');
  }, { label: 'pr-ledger' });
}

async function advanceTicketPublication({
  ctx, runner, id, details, graph, row, checkBase, currentHead, requireClean, runLocalGates, gate, script,
  bodyFile, evidenceFile, projectRoot, reconcileOnly,
}) {
  const { step, graphDir, repo } = ctx;
  const { ticket, branch, base, initial_head: initial, base_oid: baseOid } = details;
  const { progress, write, call, settled } = runner;
  const repoArgs = ['--repo', repo.slug];
  const result = pr => ({ ticket, intent: id, pr: pr.number, head: branch, base, url: pr.html_url, evidence: evidenceFile });
  const status = stage => ({ ticket, intent: id, stage, status: 'pending', pr: progress().pr || null });
  const canSubmit = !reconcileOnly && !settled && write((_progress, context) => context.mode === 'active');
  const legacy = Boolean(ctx.ticket);
  const verifyPublishedTarget = (pr, head) => {
    checkBase();
    if (matchingTicketPull(ctx, details, head)?.number !== pr.number
        || !matchingLedger(graphDir, details, pr.number) || exactRemoteRef(step, branch) !== head) {
      fail('PR_UNVERIFIED', 'the publication no longer matches the live pull request and ledger');
    }
  };
  checkBase();
  if (settled) {
    const facts = progress();
    const pr = matchingTicketPull(ctx, details, facts.head);
    if (!pr || pr.number !== facts.pr || !matchingLedger(graphDir, details, pr.number)
        || exactRemoteRef(step, branch) !== facts.head) fail('PR_UNVERIFIED', 'settled publication no longer matches the live target and ledger');
    readBoundPublishArtifact(details, currentHead(), step, script, bodyFile, evidenceFile);
    if (legacy && !facts.review?.complete) {
      const action = 'legacy-publish-review';
      const reviewId = action + '-' + digest([id, pr.number, facts.head, baseOid]);
      const existing = ctx.controller.readEffect(ctx.owner, reviewId).claim;
      if (existing && existing.status !== 'settled') {
        return withStagedRunner(ctx, reviewId, action, async recovery => {
          if (!recovery.settled) {
            recovery.write((_progress, authority) => authority.settle({ retired: true, observed: false }, 'not_applied'));
          }
          return result(pr);
        });
      }
    }
    return result(pr);
  }

  if (!fs.existsSync(bodyFile)) readBoundPublishArtifact(details, currentHead(), step, script, bodyFile, evidenceFile);
  let { head, repair } = progress();
  const helper = async stage => {
    let capabilities;
    try { capabilities = JSON.parse(script('base-merge', ['--publish-capabilities'])); }
    catch { fail('REPAIR_UNVERIFIED', 'the base repair helper does not advertise fenced publication stages'); }
    if (!Array.isArray(capabilities?.stages) || !capabilities.stages.includes(stage)) {
      fail('REPAIR_UNVERIFIED', 'the base repair helper does not support the required fenced stage');
    }
    write(facts => {
      const previous = facts.repair;
      facts.repair = { stage, ...(stage === 'pre-pr-reconcile' && previous?.progress ? { progress: previous.progress } : {}) };
    }, stage === 'pre-pr-merge');
    await call(process.execPath, [path.join(__dirname, 'base-merge.cjs'), ticket, ...gate, '--graph', graphDir,
      '--publish-intent', id, '--stage', stage], { observe: stage === 'pre-pr-reconcile' });
    const recorded = progress().repair?.result;
    if (!recorded) fail('REPAIR_UNVERIFIED', 'the helper did not record its durable repair observation');
    return recorded;
  };
  if (!head) {
    let candidate = initial;
    if (details.fallback) {
      matchingTicketPull(ctx, details, null);
      if (repair && !repair.result) {
        await helper('pre-pr-reconcile');
        repair = progress().repair;
      }
      if (!repair?.result || repair.result.disposition === 'not_applied') {
        requireClean(initial);
        if (!canSubmit) return status('repair');
        checkBase();
        matchingTicketPull(ctx, details, null);
        await helper('pre-pr-merge');
        repair = progress().repair;
      }
      if (repair?.result?.disposition !== 'applied' || repair.result.base !== baseOid) {
        fail('REPAIR_UNVERIFIED', 'the required base repair has no exact result');
      }
      candidate = repair.result.head;
      if (details.predecessor_receipt && candidate !== initial) {
        fail('WORKTREE_CHANGED', 'recovered publication must preserve the authenticated original head');
      }
      step('git', ['merge-base', '--is-ancestor', initial, candidate]);
      step('git', ['merge-base', '--is-ancestor', baseOid, candidate]);
    }
    requireClean(candidate);
    checkBase();
    write(facts => { facts.head = candidate; });
    head = candidate;
  }

  requireClean(head);
  const originalBody = fs.readFileSync(bodyFile, 'utf8');
  if (originalBody.includes('<!-- publication:')) fail('PUBLISH_REFUSED', 'the validated body already contains a host publication marker');
  fs.writeFileSync(bodyFile, originalBody + (originalBody.endsWith('\n') ? '\n' : '\n\n') + details.marker + '\n');
  runLocalGates();
  let title = `${ticket}: ${row.title}`;
  if (prHygiene.applies({ root: repo.root })) {
    const jira = row.jira ? ['--jira', row.jira] : [];
    title = script('pr-hygiene', ['format', '--project-root', repo.root, ...repoArgs,
      '--type', prHygiene.conventionalType(row.type), ...jira, '--subject', row.title]);
    script('pr-hygiene', ['check', '--project-root', repo.root, ...repoArgs, '--base', baseOid, '--head', branch,
      '--title', title, '--body-file', bodyFile, ...jira, '--json']);
  } else if (originalBody.split('\n', 1)[0] !== `Ticket: ${ticket}`) {
    fail('PUBLISH_REFUSED', 'the authenticated PR body lacks its ticket marker');
  }
  script('publish-gate', ['--worktree', ctx.worktree, '--head', head, '--managed', '--branch', branch,
    '--ticket', ticket, '--base', base, '--project-root', projectRoot, '--graph', graphDir]);
  let pr = matchingTicketPull(ctx, details, head);
  const before = progress();
  if (pr && !before.create || before.pr && pr?.number !== before.pr) {
    fail('PR_UNVERIFIED', 'a pull request exists outside the recorded creation stage or changed identity');
  }
  const liveSource = () => exactRemoteRef(step, branch);
  let remote = liveSource();
  if (pr && remote !== head || before.pushed && remote !== head
      || before.push && remote !== head && remote !== before.push.previous) {
    fail('REF_UNVERIFIED', 'origin no longer matches the recorded publication push');
  }
  if (remote === head && !before.pushed) write(facts => { facts.pushed = true; });
  if (remote !== head && !canSubmit) return status('push');
  const labels = epicFlowBase(base, row, graph) ? [PDF_REVIEW_SKIP] : [];
  const beforeMutation = () => {
    requireClean(head);
    checkBase();
  };
  const requireAbsent = () => {
    if (matchingTicketPull(ctx, details, head)) fail('PR_UNVERIFIED', 'a pull request appeared before submission');
  };
  const pin = (stage, source) => details.predecessor_receipt
    ? { publicationPin: { id, stage, source, stateDir: dispatchStateDir(ctx.options) } } : {};
  if (!pr && canSubmit) {
    if (!before.pushed && before.hook !== 'installed') {
      beforeMutation();
      write(facts => { facts.hook = 'running'; }, true);
      await call(process.execPath, [path.join(__dirname, 'install-shipyard-git-hook.cjs'), '--worktree', ctx.worktree,
        '--project-root', projectRoot, '--graph', graphDir]);
      write(facts => { facts.hook = 'installed'; });
    }
    for (const label of labels) {
      const observe = () => {
        const pages = effectJson(step, ['api', `repos/${repo.slug}/labels`, '--paginate', '--slurp']);
        if (!Array.isArray(pages) || !pages.length || pages.some(page =>
          !Array.isArray(page) || page.some(item => typeof item?.name !== 'string'))) fail('PR_UNVERIFIED', 'the repository label listing is unreadable');
        return pages.flat().some(item => item.name === label);
      };
      if (!observe()) {
        beforeMutation();
        requireAbsent();
        write(facts => { facts.label = 'running'; }, true);
        try {
          await call('gh', ['label', 'create', label, '--description', PDF_REVIEW_SKIP_DESCRIPTION, '--color', 'ededed', ...repoArgs]);
        } catch (error) {
          if (!observe()) throw error;
        }
        if (!observe()) fail('PR_UNVERIFIED', 'the requested label is missing from live repository evidence');
      }
      write(facts => { facts.label = 'present'; });
    }
    if (remote !== head) {
      if (details.predecessor_receipt && before.push) return status('push');
      beforeMutation();
      requireAbsent();
      if (liveSource() !== remote) fail('REF_UNVERIFIED', 'the source changed before push');
      if (remote) step('git', ['merge-base', '--is-ancestor', remote, head]);
      write(facts => { facts.push = { previous: remote }; }, true);
      const exactPush = ctx.ticket || details.predecessor_receipt
        ? ['--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=${details.initial_ref}:${remote || ''}`] : [];
      await call('git', ['push', '-u', ...exactPush, 'origin', `${head}:${details.initial_ref}`], pin('push', remote));
      remote = liveSource();
      if (remote !== head) fail('REF_UNVERIFIED', 'origin does not show the exact pushed head');
      write(facts => { facts.pushed = true; });
    }
    if (details.predecessor_receipt && before.create) return status('create');
    const upstream = () => step('git', ['for-each-ref', '--format=%(upstream)', details.initial_ref]);
    if (upstream() !== `refs/remotes/origin/${branch}`) {
      beforeMutation();
      write(facts => { facts.upstream = 'running'; }, true);
      await call('git', ['branch', '--set-upstream-to', `origin/${branch}`, branch]);
      if (upstream() !== `refs/remotes/origin/${branch}`) fail('REF_UNVERIFIED', 'the branch upstream did not match the authorized source');
      write(facts => { facts.upstream = 'set'; });
    }
    beforeMutation();
    requireAbsent();
    if (liveSource() !== head) fail('REF_UNVERIFIED', 'the source moved before draft creation');
    write(facts => { facts.create = { state: 'running' }; }, true);
    await call('gh', ['pr', 'create', '--base', base, '--head', branch, '--draft', '--title', title, '--body-file', bodyFile,
      ...labels.flatMap(label => ['--label', label]), ...repoArgs], pin('create', head));
    pr = matchingTicketPull(ctx, details, head);
    if (!pr) fail('PR_UNVERIFIED', 'the create outcome has no verified live pull request');
  }
  if (!pr) return status('create');
  if (!progress().pr && !pr.draft) fail('PR_UNVERIFIED', 'the outstanding create does not identify a live draft');
  checkBase();
  if (liveSource() !== head) fail('REF_UNVERIFIED', 'the source changed before the pull request was recorded');
  write((facts, authority) => {
    authority.bindPr(repo.repository, pr.number);
    facts.pr = pr.number;
  });
  write(facts => {
    recordPublishedPr(graphDir, details, pr.number, ctx.options.recordPr);
    facts.ledger = true;
  });

  if (legacy) verifyPublishedTarget(pr, head);
  write((facts, authority) => {
    authority.settle({ pr: pr.number, head, ledger: true });
  });
  return result(pr);
}

function aggregateArgs(argv, options) {
  const [action, ...args] = argv;
  if (!['create', 'ready', 'reconcile'].includes(action)) fail('USAGE', 'aggregate-pr requires create, ready or reconcile');
  const epic = action === 'reconcile' ? undefined : args.shift();
  const base = action === 'create' && args[0] && !args[0].startsWith('--') ? args.shift() : undefined;
  const subjectFlags = { create: ['expected-head', 'expected-base'], ready: ['pr', 'head', 'base-oid', 'continuation'], reconcile: [] };
  const input = exactFlags(args, ['graph-dir', 'phase', 'binding', 'repo', ...subjectFlags[action]],
    { '--graph': 'graph-dir' });
  if ((input['expected-head'] !== undefined || input['expected-base'] !== undefined)
      && (!validOid(input['expected-head']) || !validOid(input['expected-base']))) {
    fail('USAGE', 'aggregate create requires both expected commits when either is provided');
  }
  if (!input.binding || !input['graph-dir'] || !/^\d+$/.test(input.phase || '') || action !== 'reconcile' && !epic
      || action === 'ready' && (!/^[1-9]\d*$/.test(input.pr || '') || !Number.isSafeInteger(Number(input.pr)) || !validOid(input.head)
        || Boolean(input.continuation) !== Boolean(input['base-oid']) || input['base-oid'] && !validOid(input['base-oid']))) {
    fail('USAGE', 'aggregate PR operations require a graph, phase and owner binding, plus the exact PR and head for ready');
  }
  const worktree = fs.realpathSync(options.cwd || process.cwd());
  const graphDir = resolveLaunchGraphDir({ worktree, explicitGraphDir: input['graph-dir'] });
  const phase = phaseNumber(input.phase);
  const ctx = stagedContext({ graphDir, phase, input, worktree, options });
  const selectedRepo = ctx.repo.slug.toLowerCase();
  if (input.repo && input.repo.toLowerCase() !== selectedRepo) fail('REPO_UNRESOLVED', 'the aggregate repository differs from the execution origin');
  const graph = readJsonBounded(path.join(graphDir, 'tickets.json'));
  const scope = createGraphRunStore(graphDir).read().epics[epicKey(ctx.reference)];
  const members = scope.members.filter(member => member.repository === ctx.repo.repository);
  const refs = new Set(members.map(member => member.epic).filter(Boolean));
  if (refs.size !== 1 || members.some(member => !member.epic)) fail('EFFECT_HELD', 'the bound phase has no unique aggregate branch in this repository');
  const [ref] = refs;
  const branch = ref.slice('refs/heads/'.length);
  if (epic && canonicalRef(epic, 'epic branch') !== ref) fail('EFFECT_HELD', 'the requested aggregate branch is outside the bound phase');
  const projectRoot = path.resolve(graphDir, '..', '..');
  const meta = Object.entries(graph.epics || {}).find(([key, value]) => Number(key) === phase && value?.branch === branch)?.[1];
  const rows = members.map(({ ticket }) => graph.tickets[ticket]);
  if (rows.some(row => !row || row.epic !== branch || phaseNumber(row.phase) !== phase
      || row.repo && row.repo.toLowerCase() !== selectedRepo)) fail('EFFECT_HELD', 'the aggregate no longer agrees with approved phase membership');
  const foreign = rows.every(row => row.repo != null);
  const getBase = () => resolveIntegrationBranch({ projectRoot, repo: foreign ? ctx.repo.slug : null,
    exec: (_file, ghArgs) => ctx.step('gh', ['repo', 'view', ctx.repo.slug, ...ghArgs.slice(ghArgs.indexOf('--json'))]),
  });
  const integration = getBase();
  if (base && canonicalRef(base, 'integration base') !== canonicalRef(integration, 'integration base')) {
    fail('EFFECT_HELD', 'the requested base differs from the canonical integration branch');
  }
  const graphDigest = digest({ rows, meta: meta || null });
  const recheckGraph = () => {
    const current = readJsonBounded(path.join(graphDir, 'tickets.json'));
    const epic = Object.entries(current.epics || {}).find(([key, value]) => Number(key) === phase && value?.branch === branch)?.[1];
    if (digest({ rows: members.map(({ ticket }) => current.tickets[ticket] || null), meta: epic || null }) !== graphDigest
        || getBase() !== integration) fail('EFFECT_HELD', 'the aggregate graph or integration base changed during the operation');
  };
  return { ctx, input, action, branch, ref, base: integration, foreign, projectRoot, rows, members, meta, recheckGraph };
}

function containsCommit(step, oid, tip) {
  try { step('git', ['merge-base', '--is-ancestor', oid, tip]); return true; } catch { return false; }
}

// @contract: a reported base that trails the verified tip counts as the tip; any other value stays and is refused.
function verifiedBase(step, base, reported, tip) {
  if (reported === tip || !validOid(reported)) return reported;
  const present = oid => { try { step('git', ['cat-file', '-e', `${oid}^{commit}`]); return true; } catch { return false; } };
  if (!present(reported) || !present(tip)) {
    try { step('git', ['fetch', '--no-tags', 'origin', canonicalRef(base, 'integration base')]); } catch { return reported; }
  }
  return containsCommit(step, reported, tip) ? tip : reported;
}

// @contract: true when the unbound aggregate command would demand an epic owner for this target.
function epicOwnerRequired({ graphDir, phase, worktree, branch, base, controller = createRunController() }) {
  const view = controller.readEpic(bindEpic({ graphDir, phase }));
  const target = bindEffectTarget({ worktree, branch, relatedBranches: [base] });
  return view.mode !== 'legacy' || Boolean(view.restart) || view.owner !== null
    || controller.lookupProtectedTarget(target, { includeOutstanding: true }).status !== 'legacy';
}

function aggregatePull(ctx, details, number) {
  const { step, repo } = ctx;
  const rows = fullPullRequests(step, repo.slug).filter(pr => {
    if (pr.number === number || details.marker && pr.body?.split('\n').includes(details.marker)) return true;
    if (pr.head.ref !== details.branch) return false;
    const source = pr.head.repo?.full_name;
    if (typeof source !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(source)) {
      fail('PR_UNVERIFIED', 'a matching aggregate branch has no verified source repository');
    }
    if (source.toLowerCase() !== repo.slug.toLowerCase()) return false;
    // @contract: a landing this head already contains belongs to an earlier cut of the branch.
    if (pr.state !== 'closed' || !pr.merged_at || !pr.merge_commit_sha) return true;
    return !containsCommit(step, pr.merge_commit_sha, details.head);
  });
  if (rows.length > 1 || number && (rows.length !== 1 || rows[0].number !== number)) {
    fail('PR_UNVERIFIED', 'the aggregate PR identity is missing or ambiguous');
  }
  if (!rows.length) return null;
  const [row] = rows;
  const live = livePullRequest(step, repo.slug, row.number);
  const sha = verifiedBase(step, details.base, live.base?.sha, details.baseOid);
  const pr = checkPullRequest({ ...live, base: { ...live.base, sha } }, { ...details, repo: repo.slug });
  if (row.head.repo?.full_name?.toLowerCase() !== repo.slug.toLowerCase()
      || row.head.ref !== pr.head.ref || row.base.ref !== pr.base.ref
      || details.marker && (details.requireMarker || row.body?.split('\n').includes(details.marker))
        && (pr.body || '').split('\n').filter(line => line === details.marker).length !== 1) {
    fail('PR_UNVERIFIED', 'the aggregate listing and live pull request disagree on identity');
  }
  return pr;
}

function aggregateRevision(ctx, details, number) {
  const { step, repo, worktree, env } = ctx;
  const currentRefs = () => exactRemoteRef(step, details.branch) === details.head
    && exactRemoteRef(step, details.base) === details.baseOid;
  if (digest(epicAdmission.repositoryAndRoot(worktree, env)) !== digest(repo) || !currentRefs()) {
    fail('REF_UNVERIFIED', 'the live aggregate source or integration base changed');
  }
  const pr = aggregatePull(ctx, details, number);
  if (!currentRefs()) fail('REF_UNVERIFIED', 'the live aggregate source or integration base changed during verification');
  return pr;
}

function verifyAggregateSubmission({ worktree, repo, details, pr, draft, create = false }, step, env = effectEnvironment()) {
  step ??= effectStep(worktree, {}, env);
  const observed = aggregateRevision({ step, repo, worktree, env }, details, pr);
  if (create ? observed !== null : observed?.draft !== draft) {
    fail('REF_UNVERIFIED', 'the exact aggregate revision or draft state changed before submission');
  }
}

function aggregateTitleBody({ ctx, branch, base, projectRoot, rows, members, meta }, details) {
  const { worktree, step, repo } = ctx;
  const script = (name, args) => step(process.execPath, [path.join(__dirname, `${name}.cjs`), ...args]);
  const jira = meta?.jira ? ['--jira', meta.jira] : [];
  const repoArgs = ['--repo', repo.slug];
  let title, body;
  if (branch.startsWith('epic/')) {
    const label = branch.slice('epic/'.length);
    title = `epic: ${label} integration`;
    body = `Integration branch for the ${label} epic.\n\nAll ticket PRs in this phase stack into this branch; this PR merges the whole phase into ${base} once every ticket is green and integrated.\n\nEpic: ${branch}`;
  } else {
    const subject = String(meta?.phaseDir || path.basename(path.dirname(rows[0]?.plan || '')))
      .replace(/^\d+-?/, '').replace(/-/g, ' ').toLowerCase();
    if (!subject.trim()) fail('PUBLISH_REFUSED', 'the aggregate subject is unavailable in the bound graph');
    title = script('pr-hygiene', ['format', '--project-root', projectRoot, ...repoArgs, '--type', 'feat', ...jira, '--subject', subject]);
    // @contract: describe what this branch adds to its base; work an earlier landing of the epic carried is left out.
    const recorded = readJsonBounded(path.join(ctx.graphDir, 'delivery-state.json')) || {};
    const board = object(recorded.tickets) ? recorded.tickets : recorded;
    const carried = rows.filter((_row, index) => {
      let state = board[members[index].ticket];
      for (let hops = members.length; hops && state?.merged_into && state.merged_into !== branch; hops--) {
        const carrier = Object.values(board).find(item => (item?.pr_branch || item?.branch) === state.merged_into && item.status === 'merged');
        if (!carrier) break;
        state = carrier;
      }
      const oid = state?.merge_sha;
      return oid && containsCommit(step, oid, details.head) && !containsCommit(step, oid, details.baseOid);
    });
    body = (carried.length ? carried : rows).map(row => `- ${row.title}`).join('\n');
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-aggregate-'));
  const file = path.join(directory, 'body.md');
  try {
    fs.writeFileSync(file, `${body}\n\n${details.marker}\n`, { mode: 0o600 });
    if (step('git', ['rev-parse', '--verify', details.ref + '^{commit}']) !== details.head) {
      fail('REF_UNVERIFIED', 'the local aggregate branch differs from the verified remote head');
    }
    script('pr-hygiene', ['check', '--project-root', worktree, ...repoArgs, '--base', details.baseOid, '--head', branch,
      '--title', title, '--body-file', file, ...(!branch.startsWith('epic/') ? jira : [])]);
    return { title, file, directory };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function aggregateChecks(ctx, pr) {
  const argv = ['pr', 'checks', String(pr.number), '--repo', ctx.repo.slug, '--json', CHECK_FIELDS];
  const text = value => value == null ? '' : String(value);
  let answer;
  // @invariant: the rows gh pr checks prints are the answer; its non-zero exit on red or pending is not.
  try {
    const stdout = (ctx.options.run || ctx.options.read || execStep)('gh', argv, ctx.worktree, ctx.env);
    answer = { stdout: text(stdout), stderr: '', status: 0 };
  } catch (error) {
    answer = { stdout: text(error.stdout), stderr: text(error.stderr), status: error.status ?? null,
      ...(error.status == null && { error }) };
  }
  let rows = null;
  try {
    const parsed = JSON.parse(answer.stdout);
    if (Array.isArray(parsed)) rows = parsed;
  } catch { rows = null; }
  const checks = classify(withoutPdfReview(rows));
  if (checks.unavailable) {
    fail('CI_UNVERIFIED', `aggregate ready: the epic checks cannot be read (${unavailableNote(answer)})`);
  }
  if (checks.failing > 0) {
    fail('CI_UNVERIFIED', `aggregate ready: the epic pull request has ${checks.failing} failing check(s)`);
  }
  if (checks.cancelled > 0) {
    fail('CI_UNVERIFIED', `aggregate ready: ${checks.cancelled} check run(s) of the epic pull request were cancelled`);
  }
  if (!isGreen(checks)) {
    fail('CI_UNVERIFIED', `aggregate ready: ${checks.pending} check(s) of the epic pull request are still running`);
  }
  if (noCiHold(checks, { autoMerge: true,
    mergeWithoutCi: () => pipelineConfig.loadConfig(path.resolve(ctx.graphDir, '..', '..')).config.merge_without_ci })) {
    fail('CI_UNVERIFIED', `aggregate ready: ${NO_CI_WHY}`);
  }
}

function aggregatePdfReview(ctx, pr) {
  const reviews = require('./phase-code-review.cjs');
  const owed = (ctx.options.pdfReviewOwed || reviews.pdfReviewOwed)({ worktree: ctx.worktree, repo: ctx.repo.slug, pr: pr.number },
    { execFileSync });
  if (!['not_applicable', 'done'].includes(owed?.state)) {
    fail('REVIEW_UNVERIFIED', `aggregate ready: the pdf-review of the epic pull request is ${owed?.state ?? 'unknown'} (${owed?.reason ?? 'pdf_review_unreadable'})`);
  }
}

function aggregateReview(ctx, input, pr) {
  const live = { number: pr.number, state: 'OPEN', headRefName: pr.head.ref, headRefOid: pr.head.sha,
    baseRefName: pr.base.ref, baseRefOid: pr.base.sha };
  const args = { worktree: ctx.worktree, worktreePath: ctx.worktree, graphDir: ctx.graphDir, phase: ctx.phase,
    repo: input.foreign ? ctx.repo.slug : null, pr: pr.number, live };
  if (ctx.options.aggregateReview) {
    if (ctx.options.aggregateReview(args) !== true) fail('REVIEW_UNVERIFIED', 'aggregate current-head review evidence is missing');
    aggregatePdfReview(ctx, pr);
    return;
  }
  const reviews = require('./phase-code-review.cjs');
  const gate = reviews.evaluateGate(reviews.status(args, {
    defaultBranch: input.base,
    execFileSync: (file, argv, options) => file === 'gh' && argv[0] === 'repo' && argv[1] === 'view'
      ? ctx.step('gh', ['repo', 'view', ctx.repo.slug, ...argv.slice(argv.indexOf('--json'))])
      : execFileSync(file, argv, options),
  }));
  const verdict = require('./role-artifact.cjs').currentArchitectureVerdict({
    ...args, head: live.headRefOid, headBranch: live.headRefName, baseName: live.baseRefName, baseCommit: live.baseRefOid,
  });
  if (!gate.ok || verdict?.authenticated !== true || verdict.verdict !== 'conform'
      || verdict.head !== live.headRefOid || verdict.base_commit !== live.baseRefOid || verdict.pr !== pr.number) {
    fail('REVIEW_UNVERIFIED', 'aggregate ready requires current phase code and architecture review evidence');
  }
  aggregatePdfReview(ctx, pr);
  aggregateChecks(ctx, pr);
}

function aggregateReadyIntent({ repository, ref, baseRef, pr, head, baseOid }, readEffect) {
  const subject = [repository, ref, baseRef, pr, head];
  const legacy = 'aggregate-ready-' + digest(subject);
  return readEffect(legacy)?.local?.operation?.details?.baseOid === baseOid ? legacy
    : 'aggregate-ready-' + digest([...subject, baseOid]);
}

const ORDINARY_FLAGS = {
  create: ['graph-dir', 'phase', 'repo', 'expected-head', 'expected-base'],
  ready: ['graph-dir', 'phase', 'repo', 'pr', 'head'],
};

function ordinaryRequested(argv, options) {
  return ['create', 'ready'].includes(argv[0]) && !argv.includes('--binding')
    && !effectEnvironment(options).SHIPYARD_EPIC_BINDING;
}

function ordinaryScope(action, argv, options) {
  const args = argv.slice(1);
  const epic = args.shift();
  const requestedBase = action === 'create' && args[0] && !args[0].startsWith('--') ? args.shift() : undefined;
  const input = exactFlags(args, ORDINARY_FLAGS[action], { '--graph': 'graph-dir' });
  if ((input['expected-head'] !== undefined || input['expected-base'] !== undefined)
      && (!validOid(input['expected-head']) || !validOid(input['expected-base']))) {
    fail('USAGE', 'aggregate create requires both expected commits when either is provided');
  }
  if (!epic || !input['graph-dir'] || input.phase !== undefined && !/^\d+$/.test(input.phase)) {
    fail('USAGE', 'aggregate PR operations require an epic branch and a graph');
  }
  if (action === 'ready' && (!/^[1-9]\d*$/.test(input.pr || '') || !Number.isSafeInteger(Number(input.pr)) || !validOid(input.head))) {
    fail('USAGE', 'aggregate PR operations require a graph, phase and owner binding, plus the exact PR and head for ready');
  }
  const worktree = fs.realpathSync(options.cwd || process.cwd());
  const graphDir = resolveLaunchGraphDir({ worktree, explicitGraphDir: input['graph-dir'] });
  const env = effectEnvironment(options);
  const repo = epicAdmission.repositoryAndRoot(worktree, env);
  if (!repo.slug) fail('REPO_UNRESOLVED', 'pull request effects require a verified GitHub origin');
  if (input.repo && input.repo.toLowerCase() !== repo.slug.toLowerCase()) {
    fail('REPO_UNRESOLVED', 'the aggregate repository differs from the execution origin');
  }
  const ctx = { graphDir, env, repo, worktree, options, step: effectStep(worktree, options, env) };
  const ref = canonicalRef(epic, 'epic branch');
  const branch = ref.slice('refs/heads/'.length);
  const graph = readJsonBounded(path.join(graphDir, 'tickets.json'));
  const slug = repo.slug.toLowerCase();
  const entries = Object.entries(graph.tickets || {}).filter(([, row]) => row.epic === branch
    && (!row.repo || row.repo.toLowerCase() === slug));
  const phases = new Set(entries.map(([, row]) => phaseNumber(row.phase)));
  if (phases.size !== 1 || input.phase !== undefined && !phases.has(phaseNumber(input.phase))) {
    fail('EFFECT_HELD', 'the epic branch is not an epic of this graph');
  }
  const [phase] = phases;
  ctx.phase = phase;
  const rows = entries.map(([, row]) => row);
  const members = entries.map(([ticket]) => ({ ticket }));
  const meta = Object.entries(graph.epics || {}).find(([key, value]) => Number(key) === phase && value?.branch === branch)?.[1] || null;
  const foreign = rows.every(row => row.repo != null);
  const projectRoot = path.resolve(graphDir, '..', '..');
  const integration = resolveIntegrationBranch({ projectRoot, repo: foreign ? repo.slug : null,
    exec: (_file, ghArgs) => ctx.step('gh', ['repo', 'view', repo.slug, ...ghArgs.slice(ghArgs.indexOf('--json'))]) });
  // @security: an unbound effect is allowed only when no epic record and no protection covers the target.
  if (epicOwnerRequired({ graphDir, phase, worktree, branch, base: integration })) {
    fail('EPIC_OWNER_REQUIRED', 'the effect requires a current epic binding');
  }
  if (requestedBase && canonicalRef(requestedBase, 'integration base') !== canonicalRef(integration, 'integration base')) {
    fail('EFFECT_HELD', 'the requested base differs from the canonical integration branch');
  }
  const base = integration;
  const head = exactRemoteRef(ctx.step, branch), baseOid = exactRemoteRef(ctx.step, base);
  if (!head || !baseOid) fail('REF_UNVERIFIED', 'origin has no verified aggregate head and integration base');
  if (input['expected-head'] !== undefined && (input['expected-head'] !== head || input['expected-base'] !== baseOid)) {
    fail('REF_UNVERIFIED', 'the aggregate source or integration base differs from the expected commits');
  }
  const details = { repo: repo.slug, repository: repo.repository, common: repo.common, branch, ref,
    base, baseRef: canonicalRef(base, 'integration base'), head, baseOid,
    marker: `<!-- integration-publication:${crypto.randomUUID()} -->` };
  return { ctx, input, branch, ref, base, head, baseOid, rows, members, meta, foreign, projectRoot, details };
}

function ordinaryReady({ ctx, input, base, head, foreign, details }) {
  const { step, repo, worktree, env } = ctx;
  const ready = number => ({ pr: number, draft: false, head, base, state: 'ready' });
  if (input.head !== details.head) fail('REF_UNVERIFIED', 'ready requires the current aggregate head');
  const pr = aggregateRevision(ctx, details, Number(input.pr));
  if (!pr) fail('PR_UNVERIFIED', 'aggregate ready requires one verified aggregate pull request');
  if (!pr.draft) return ready(pr.number);
  aggregateReview(ctx, { foreign, base }, pr);
  const reviewed = aggregateRevision(ctx, details, pr.number);
  if (!reviewed?.draft) fail('PR_UNVERIFIED', 'the aggregate pull request changed state during the review check');
  verifyAggregateSubmission({ worktree, repo, details, pr: pr.number, draft: true }, step, env);
  step('gh', ['pr', 'ready', String(pr.number), '--repo', repo.slug]);
  let after = null;
  try { after = aggregateRevision(ctx, details, pr.number); } catch { after = null; }
  if (!after || after.head.sha !== details.head || after.base.sha !== details.baseOid) {
    step('gh', ['pr', 'ready', String(pr.number), '--undo', '--repo', repo.slug]);
    fail('EFFECT_HELD', 'aggregate readiness changed revision and the PR was returned to draft');
  }
  if (after.draft) fail('PR_UNVERIFIED', 'the ready operation has no verified live result');
  return ready(pr.number);
}

async function ordinaryAggregate(argv, options) {
  const scope = ordinaryScope(argv[0], argv, options);
  if (argv[0] === 'ready') return ordinaryReady(scope);
  const { ctx, branch, base, head, baseOid, rows, members, meta, projectRoot, details } = scope;
  const { step, repo, worktree, env } = ctx;
  const print = (pr, state) => ({ pr: pr?.number || null, draft: pr?.draft ?? null, head, base, state });
  const existing = aggregateRevision(ctx, details, null);
  if (existing) return print(existing, 'open');
  const comparison = effectJson(step, ['api', `repos/${repo.slug}/compare/${baseOid}...${head}`]);
  if (!Number.isSafeInteger(comparison?.ahead_by) || comparison.ahead_by < 0 || comparison.base_commit?.sha !== baseOid) {
    fail('REF_UNVERIFIED', 'the aggregate diff could not be verified');
  }
  if (comparison.ahead_by === 0) return print(null, 'no-diff');
  const body = aggregateTitleBody({ ctx, branch, base, projectRoot, rows, members, meta }, details);
  try {
    verifyAggregateSubmission({ worktree, repo, details, pr: null, create: true }, step, env);
    step('gh', ['pr', 'create', '--repo', repo.slug, '--base', base, '--head', branch, '--draft',
      '--title', body.title, '--body-file', body.file]);
  } finally { fs.rmSync(body.directory, { recursive: true, force: true }); }
  const pr = aggregateRevision(ctx, details, null);
  if (!pr || !pr.draft || (pr.body || '').split('\n').filter(line => line === details.marker).length !== 1) {
    fail('PR_UNVERIFIED', 'aggregate creation has no verified live result');
  }
  return print(pr, 'open');
}

async function aggregatePr(argv, options = {}) {
  if (ordinaryRequested(argv, options)) return ordinaryAggregate(argv, options);
  const input = aggregateArgs(argv, options);
  const { ctx, action, branch, ref, base, recheckGraph } = input;
  const { controller, owner, step, repo, worktree } = ctx;
  const baseRef = canonicalRef(base, 'integration base');
  const createId = 'aggregate-create-' + digest([repo.repository, ref, baseRef]);
  const create = controller.readEffect(owner, createId);
  const head = exactRemoteRef(step, branch), baseOid = exactRemoteRef(step, base);
  if (!head || !baseOid) fail('REF_UNVERIFIED', 'origin has no verified aggregate head and integration base');
  if (input.input['expected-head'] !== undefined
      && (input.input['expected-head'] !== head || input.input['expected-base'] !== baseOid)) {
    fail('REF_UNVERIFIED', 'the aggregate source or integration base differs from the expected commits');
  }
  const createDetails = create.local?.operation.details;
  const knownAggregate = create.claim?.progress?.pr;
  const identity = { repo: repo.slug, repository: repo.repository, common: repo.common, branch, ref, base, baseRef, head, baseOid,
    ...(createDetails?.marker && { marker: createDetails.marker, requireMarker: !createDetails.known_pr && Boolean(knownAggregate) }) };
  const targetFor = pr => bindEffectTarget({ worktree, branch, ...(pr ? { pr } : {}) });
  const verifyTarget = pr => controller.assertTargetOwner(owner, bindEffectTarget({ worktree, branch,
    relatedBranches: [base], ...(pr ? { pr } : {}) }));
  const scope = verifyTarget(input.input.pr ? Number(input.input.pr) : null);
  const pending = controller.pendingStagedEffects(owner, targetFor(), ['aggregate-create', 'aggregate-ready']);
  const live = (details, pr) => {
    recheckGraph();
    const current = aggregateRevision(ctx, details, pr);
    if (current) verifyTarget(current.number);
    return current;
  };
  const repoArgs = ['--repo', repo.slug];
  function print(pr, state) {
    return { pr: pr?.number || null, draft: pr?.draft ?? null, head, base, state };
  }
  const moved = effect => effect.operation.details.base !== base || effect.operation.details.head !== head
    || effect.operation.details.baseOid !== baseOid;
  const supersedes = (details, observed) => observed.head !== details.head || observed.baseOid !== details.baseOid;
  const heldReady = pending.find(effect => effect.operation.action === 'aggregate-ready'
    && (input.input.continuation ? effect.intent_id === input.input.continuation
      : effect.status !== 'settled' && (moved(effect) || effect.progress?.ready === 'blocked')));
  const readinessProof = claim => {
    const record = createGraphRunStore(ctx.graphDir).read().epics[epicKey(ctx.reference)];
    const { aggregateReadinessContinuation, aggregateReadinessReceipt } = require('./run-controller.cjs');
    const observation = aggregateReadinessContinuation(record, claim);
    if (!observation) return null;
    const proof = record.restart?.reconciled?.continuations?.[claim.intent_id];
    return { ...observation, legacyReadiness: proof?.stage === 'untouched'
      || Boolean(proof && proof.receipt !== aggregateReadinessReceipt(claim)) };
  };
  if (input.input.continuation) {
    const continuation = readinessProof(heldReady);
    if (!continuation || continuation.pr !== Number(input.input.pr) || continuation.head !== input.input.head
        || continuation.base_oid !== input.input['base-oid']) {
      fail('EFFECT_HELD', 'the aggregate readiness continuation is missing or differs from its verified revision');
    }
  }
  for (const effect of pending) {
    if (effect.status === 'settled') controller.settleEffect(owner, effect.intent_id);
  }
  if (heldReady && action !== 'create') {
    const details = heldReady.operation.details;
    if (action === 'ready' && !input.input.continuation && (Number(input.input.pr) !== details.pr || input.input.head !== head)) {
      fail('PR_UNVERIFIED', 'ready requires the exact aggregate PR and its current head');
    }
    controller.linkEffect(owner, heldReady.intent_id, { resumeReserved: true });
    return withStagedRunner(ctx, heldReady.intent_id, 'aggregate-ready', runner =>
      advanceReadiness(details, runner));
  }
  if (heldReady || pending.some(effect => effect.status !== 'settled' && moved(effect))) {
    fail('EFFECT_HELD', 'an outstanding aggregate effect binds a different or blocked revision');
  }

  function observeReadiness(details) {
    const pinned = { ...details, ...identity, head: details.head, baseOid: details.baseOid };
    try { return { observed: pinned, pr: live(pinned, details.pr) }; }
    catch {
      try {
        const observed = { ...identity, head: exactRemoteRef(step, branch), baseOid: exactRemoteRef(step, base) };
        if (!observed.head || !observed.baseOid) fail('REF_UNVERIFIED', 'origin has no verified aggregate revision');
        return { observed, pr: live(observed, details.pr) };
      } catch (error) {
        fail('EFFECT_HELD', `aggregate readiness is pending until the exact revision can be verified: ${error.message}`);
      }
    }
  }

  async function advanceReadiness(details, { claim, write, call, progress, settled }) {
    const continuation = readinessProof(claim);
    if (details.branch !== branch || details.base !== base || details.common !== repo.common
        || details.repository !== repo.repository) fail('PR_UNVERIFIED', 'the aggregate identity changed during readiness');
    let { observed, pr } = observeReadiness(details);
    if (settled) {
      if (progress().ready === 'superseded') return print(pr, 'superseded');
      if (supersedes(details, observed) || pr.draft) fail('PR_UNVERIFIED', 'the previously ready aggregate changed revision or draft state');
      return print(pr, 'ready');
    }
    const canSubmit = action !== 'reconcile' && !(input.input.continuation && supersedes(details, observed))
      && write((_facts, context) => context.mode === 'active');
    const settleReady = () => {
      write((facts, authority) => {
        facts.pr = pr.number;
        facts.draft = false;
        authority.settle({ pr: pr.number, head: details.head, draft: false });
      });
      return { ...print(pr, 'ready'), head: details.head };
    };
    const restoreDraft = async () => {
      const state = progress();
      if (continuation) {
        const attempted = write((facts, authority) => facts.readiness_attempt_epoch === authority.epoch
          || continuation.legacyReadiness && facts.ready === 'running' && facts.readiness_attempt_epoch === undefined);
        if (attempted && !pr.draft) {
          fail('EFFECT_HELD', 'the prior readiness submission is ambiguous on a newer revision; review the live PR');
        }
        write((facts, authority) => {
          facts.ready = 'superseded';
          authority.settle({ pr: pr.number, head: observed.head, base_oid: observed.baseOid,
            draft: pr.draft, superseded: true }, 'not_applied');
        });
        return { ...print(pr, 'superseded'), head: observed.head };
      }
      const submissionStarted = Boolean(state.ready);
      if (submissionStarted) write(facts => { facts.ready = 'blocked'; });
      if (!pr.draft && submissionStarted && canSubmit) {
        let submissionError;
        try {
          await call('gh', ['pr', 'ready', String(details.pr), '--undo', ...repoArgs],
            { readyPin: { worktree, repo, details: observed, pr: details.pr, draft: false } });
        } catch (error) { submissionError = error; }
        ({ observed, pr } = observeReadiness(details));
        if (!supersedes(details, observed)) {
          return pr.draft ? { ...print(pr, 'pending'), head: details.head } : settleReady();
        }
        if (!pr.draft && submissionError) {
          fail('EFFECT_HELD', `aggregate readiness is blocked until an exact draft can be verified: ${submissionError.message}`);
        }
      }
      if (!pr.draft) fail('EFFECT_HELD', 'aggregate readiness is blocked until an exact draft can be verified');
      write((facts, authority) => {
        facts.ready = 'superseded';
        authority.settle({ pr: pr.number, head: observed.head, base_oid: observed.baseOid, draft: true, superseded: true }, 'not_applied');
      });
      return { ...print(pr, 'superseded'), head: observed.head };
    };
    if (supersedes(details, observed)) return restoreDraft();
    if (!pr.draft) return settleReady();
    if (!canSubmit) return { ...print(pr, 'pending'), head: details.head,
      ...(action === 'reconcile' && [undefined, 'running'].includes(progress().ready) && { unapplied_ready: {
        intent_id: claim.intent_id, pr: pr.number, head: observed.head, base_oid: observed.baseOid,
      } }) };
    aggregateReview(ctx, input, pr);
    ({ observed, pr } = observeReadiness(details));
    if (supersedes(details, observed)) return restoreDraft();
    if (!pr.draft) return settleReady();

    write(facts => { facts.ready = 'running'; }, true);
    let submissionError;
    try {
      await call('gh', ['pr', 'ready', String(details.pr), ...repoArgs],
        { readyPin: { worktree, repo, details: observed, pr: details.pr, draft: true, continuedReadiness: Boolean(continuation) } });
    } catch (error) { submissionError = error; }
    ({ observed, pr } = observeReadiness(details));
    if (supersedes(details, observed)) return restoreDraft();
    if (pr.draft) {
      if (submissionError) throw submissionError;
      fail('PR_UNVERIFIED', 'the ready operation has no verified live result');
    }
    return settleReady();
  }

  async function createOrRecover() {
    const kind = 'aggregate-create';
    const pinned = create.local?.operation.details;
    if (create.claim?.status === 'settled') {
      if (!Number.isSafeInteger(create.claim.progress?.pr)) fail('PR_UNVERIFIED', 'the recorded aggregate PR number is missing');
      const pr = live(identity, create.claim.progress.pr);
      if (!pr) fail('PR_UNVERIFIED', 'the previously recorded aggregate could not be verified');
      return print(pr, 'open');
    }
    if (!pinned && action === 'reconcile') return null;
    const details = pinned || { ...identity, marker: `<!-- integration-publication:${crypto.randomUUID()} -->` };
    if (details.common !== identity.common || details.repository !== identity.repository
        || details.head !== head || details.base !== base || details.baseOid !== baseOid) {
      fail('REF_UNVERIFIED', 'the live aggregate differs from the outstanding create intent');
    }
    const known = pinned?.known_pr || create.claim?.progress?.pr;
    let pr = live(details, known);
    if (!pinned) {
      if (!pr) {
        const comparison = effectJson(step, ['api', `repos/${repo.slug}/compare/${baseOid}...${head}`]);
        if (!Number.isSafeInteger(comparison?.ahead_by) || comparison.ahead_by < 0 || comparison.base_commit?.sha !== baseOid) {
          fail('REF_UNVERIFIED', 'the aggregate diff could not be verified');
        }
        if (comparison.ahead_by === 0) {
          if (live(details, null)) fail('PR_UNVERIFIED', 'an aggregate appeared during the no-diff observation');
          verifyTarget();
          return print(null, 'no-diff');
        }
        if (input.input['expected-head'] && live(details, null)) {
          fail('PR_UNVERIFIED', 'an aggregate appeared before the create reservation');
        }
      }
      details.known_pr = pr?.number || null;
    }
    if (!create.claim && (scope.mode !== 'active' || action === 'reconcile')) return print(pr, 'pending');
    if (create.claim) controller.linkEffect(owner, createId, { resumeReserved: true });
    else reserveStaged(ctx, createId, kind, targetFor(details.known_pr), { head, base, details });
    return withStagedRunner(ctx, createId, kind, async ({ write, progress, call, settled }) => {
      if (settled) return print(live(details, progress().pr), 'open');
      const observed = progress();
      pr = live(details, observed.pr || details.known_pr);
      if (pr && !observed.create && !details.known_pr) fail('PR_UNVERIFIED', 'an aggregate appeared outside the recorded creation stage');
      if (!pr && action !== 'reconcile' && write((_facts, context) => context.mode === 'active')) {
        const body = aggregateTitleBody(input, details);
        try {
          if (live(details, null)) fail('PR_UNVERIFIED', 'an aggregate appeared before draft creation');
          write(facts => { facts.create = 'running'; }, true);
          await call('gh', ['pr', 'create', ...repoArgs, '--base', base, '--head', branch, '--draft',
            '--title', body.title, '--body-file', body.file], { readyPin: { worktree, repo, details, create: true } });
          pr = live(details, null);
          if (!pr) fail('PR_UNVERIFIED', 'aggregate creation has no verified live result');
        } finally { fs.rmSync(body.directory, { recursive: true, force: true }); }
      }
      if (!pr) return print(null, 'pending');
      if (!details.known_pr && (!pr.draft || (pr.body || '').split('\n').filter(line => line === details.marker).length !== 1)) {
        fail('PR_UNVERIFIED', 'the aggregate is not an exact draft from the reserved creation');
      }
      write((facts, authority) => {
        authority.bindPr(repo.repository, pr.number);
        facts.pr = pr.number;
        facts.draft = pr.draft;
        authority.settle({ pr: pr.number, head, draft: pr.draft });
      });
      return print(pr, 'open');
    });
  }

  if (action === 'create') return createOrRecover();
  if (action === 'reconcile' && create.claim?.status !== 'settled') {
    const observed = await createOrRecover();
    if (observed?.state === 'pending') return observed;
  }
  const prNumber = action === 'ready' ? Number(input.input.pr) : knownAggregate;
  if (knownAggregate && prNumber !== knownAggregate) fail('PR_UNVERIFIED', 'ready names a different PR than the recorded aggregate');
  if (input.input.head && input.input.head !== head) fail('REF_UNVERIFIED', 'ready requires the current aggregate head');
  const pr = live(identity, prNumber);
  if (!pr) {
    if (action === 'reconcile') return print(null, 'absent');
    fail('PR_UNVERIFIED', 'aggregate ready requires one verified aggregate pull request');
  }
  const readyId = aggregateReadyIntent({ ...identity, pr: pr.number }, id => controller.readEffect(owner, id));
  const ready = controller.readEffect(owner, readyId);
  const kind = 'aggregate-ready';
  if (!ready.local && action === 'reconcile') return print(pr, 'open');
  const details = ready.local?.operation.details || { ...identity, pr: pr.number };
  if (details.common !== identity.common || details.baseOid !== baseOid) fail('REF_UNVERIFIED', 'the reserved ready target changed');
  if (ready.claim?.status === 'settled') {
    if (ready.claim.settlement?.evidence.superseded) return print(pr, 'superseded');
    if (pr.draft) fail('PR_UNVERIFIED', 'the previously ready aggregate is a draft again');
    return print(pr, 'ready');
  }
  if (!ready.claim && (scope.mode !== 'active' || action === 'reconcile')) return print(pr, 'pending');
  if (!ready.local) aggregateReview(ctx, input, pr);
  if (ready.claim) controller.linkEffect(owner, readyId, { resumeReserved: true });
  else reserveStaged(ctx, readyId, kind, targetFor(pr.number), { head, base, details });
  return withStagedRunner(ctx, readyId, kind, runner => advanceReadiness(details, runner));
}

function ensureLabel(step, label, description, repoArgs) {
  const listed = step(`label ${label}`, 'gh', ['label', 'list', '--json', 'name', '--limit', '1000', ...repoArgs]);
  let names;
  try { names = JSON.parse(listed).map((entry) => entry.name); } catch (error) {
    return fail('PUBLISH_REFUSED', `label ${label} refused: gh label list returned no label list: ${String(listed).trim() || error.message}`);
  }
  if (!names.includes(label)) {
    step(`label ${label}`, 'gh', ['label', 'create', label, '--description', description, '--color', 'ededed', ...repoArgs]);
  }
}

function flagValue(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

function parseLaunchArgs(argv) {
  const flags = new Set(['--runtime', '--ticket', '--role', '--graph-dir', '--claim']);
  for (let index = 0; index < argv.length; index += 2) {
    if (!flags.delete(argv[index]) || !argv[index + 1] || argv[index + 1].startsWith('--')) {
      fail('USAGE', 'launch requires unique flags with a value');
    }
  }
  const runtime = flagValue(argv, '--runtime');
  const ticket = flagValue(argv, '--ticket');
  const role = flagValue(argv, '--role');
  const graphDir = flagValue(argv, '--graph-dir');
  if (runtime !== 'claude' && runtime !== 'codex') {
    fail('USAGE', 'usage: deliver-dispatch.cjs launch --runtime claude|codex --ticket <id> --role <role> [--graph-dir <d>]');
  }
  if (typeof ticket !== 'string' || !ticket) fail('USAGE', '--ticket is required');
  if (typeof role !== 'string' || !role) fail('USAGE', '--role is required');
  return { runtime, ticket, role, graphDir, claim: flagValue(argv, '--claim') };
}

function buildFail(field, message, hintCode) {
  const error = new Error(`deliver-dispatch: ${message}`);
  error.code = 'BUILD_REFUSED';
  error.field = field;
  if (hintCode) error.details = { hint_code: hintCode };
  error.exitCode = 2;
  throw error;
}

function parseBuildArgs(argv) {
  const role = argv[0];
  const ticket = argv[1];
  if (!['arch-review', 'code-review', 'ci-fix', 'review-fix', 'drift-check', 'research', 'decomposition'].includes(role)) {
    buildFail('--role', 'build role must be arch-review, code-review, ci-fix, review-fix, drift-check, research, or decomposition');
  }
  if (typeof ticket !== 'string' || !ticket.trim()) buildFail('<ticket>', 'build ticket or planning input is required');
  const args = { role, ticket, runtime: 'claude' };
  const seen = new Set();
  for (let index = 2; index < argv.length; index++) {
    const flag = argv[index];
    if (!['--runtime', '--pr', '--failure-file', '--review-file', '--line', '--phase', '--graph', '--repo', '--duty'].includes(flag)) {
      buildFail(flag, `unsupported build field ${flag}`);
    }
    if (seen.has(flag)) buildFail(flag, `${flag} may be supplied only once`);
    seen.add(flag);
    const value = argv[++index];
    if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) {
      buildFail(flag, `${flag} requires a value`);
    }
    if (flag === '--runtime') {
      if (value !== 'claude' && value !== 'codex') buildFail(flag, '--runtime must be claude or codex');
      args.runtime = value;
    } else if (flag === '--pr') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
        buildFail(flag, '--pr must be a positive integer');
      }
      args.pr = Number(value);
    } else if (flag === '--repo') args.repo = value;
    else if (flag === '--graph') args.graphDir = value;
    else if (flag === '--duty') args.duty = value;
    else if (flag === '--line') args.line = value;
    else if (flag === '--phase') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
        buildFail(flag, '--phase must be a positive integer');
      }
      args.phase = Number(value);
    } else if (flag === '--failure-file') args.failureFile = value;
    else args.reviewFile = value;
  }
  if (role === 'ci-fix' && !args.failureFile) buildFail('--failure-file', 'ci-fix requires --failure-file <f>');
  if (args.duty && (!['arch-review', 'ci-fix', 'review-fix'].includes(role) || args.phase || !args.graphDir)) {
    buildFail('--duty', '--duty requires a ticket duty role and its explicit graph');
  }
  if (role === 'review-fix' && !args.reviewFile) buildFail('--review-file', 'review-fix requires --review-file <f>');
  if (role !== 'ci-fix' && args.failureFile) buildFail('--failure-file', '--failure-file is only valid for ci-fix');
  if (role !== 'review-fix' && args.reviewFile) buildFail('--review-file', '--review-file is only valid for review-fix');
  if (role !== 'research' && args.line) buildFail('--line', '--line is only valid for research');
  if (role === 'research' && args.line && !Object.hasOwn(RESEARCH_LINES, args.line)) {
    buildFail('--line', `unsupported research line ${args.line}`);
  }
  if (role === 'research' && args.line) {
    buildFail('--line', 'initial research builds all four canonical lines in one host request; omit --line');
  }
  if (role === 'research' && !/^INV-[A-Za-z0-9-]+$/.test(ticket)) {
    buildFail('<INV-id>', `invalid investigation id ${ticket}`);
  }
  if (role === 'code-review' && (!args.phase || !args.pr)) buildFail('--phase/--pr', 'code-review requires --phase and --pr');
  if (role === 'decomposition' && !args.phase) buildFail('--phase', 'decomposition requires --phase <N>');
  if (!['decomposition', 'arch-review', 'code-review', 'research'].includes(role) && args.phase) {
    buildFail('--phase', '--phase is only valid for research, decomposition, or phase architecture review');
  }
  if (role === 'decomposition' && !/^INV-[A-Za-z0-9-]+$/.test(ticket)
      && !/^ADR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(ticket)) {
    buildFail('<INV-id|ADR-id>', `invalid planning input id ${ticket}`);
  }
  if ((role === 'research' || role === 'decomposition') && args.pr !== undefined) {
    buildFail('--pr', '--pr is not valid for planning requests');
  }
  if (args.repo !== undefined && !(['arch-review', 'code-review'].includes(role) && args.phase)) buildFail('--repo', '--repo requires phase architecture review');
  return args;
}

function resolveBuildGraphDir(worktree, options, { optional = false } = {}) {
  if (!options.graphDir && process.env.SHIPYARD_GRAPH_DIR)
    options = { ...options, graphDir: process.env.SHIPYARD_GRAPH_DIR };
  if (options.graphDir) {
    if (!fs.existsSync(path.join(options.graphDir, 'tickets.json'))) {
      buildFail('--graph-dir', `canonical ticket graph is unavailable: ${options.graphDir}`);
    }
    try { return canonicalizeGraphDir(options.graphDir, worktree, 'flag'); }
    catch (error) { buildFail('--graph-dir', error.message.replace(/^deliver-dispatch: /, '')); }
  }
  const resolved = resolveGraphDir([], worktree);
  // A planning build that precedes the first decomposition has no graph to find: decompose
  // is what creates it. Only that case may proceed graph-less; a graph that was named but is
  // missing, or one that exists but is invalid, still refuses.
  if (optional && resolved.how === 'none') return null;
  if (resolved.how === 'none' || !fs.existsSync(path.join(resolved.dir, 'tickets.json'))) {
    buildFail('graph', `no canonical ticket graph found (looked in ${resolved.dir}); ${graphRemedy('--graph')}`);
  }
  try { return canonicalizeGraphDir(resolved.dir, worktree, resolved.how); }
  catch (error) { buildFail('graph', error.message.replace(/^deliver-dispatch: /, '')); }
}

function buildTicketContext(args, options) {
  const cwd = options.cwd || process.cwd();
  let worktree;
  try { worktree = fs.realpathSync(cwd); }
  catch { buildFail('worktree', `ticket worktree ${cwd} does not exist`); }
  const graphDir = resolveBuildGraphDir(worktree, options);
  const graph = readJsonBounded(path.join(graphDir, 'tickets.json'));
  const row = graph && object(graph.tickets) ? graph.tickets[args.ticket] : null;
  if (!object(row)) buildFail('ticket', `ticket ${args.ticket} has no canonical graph entry in ${graphDir}`);
  if (typeof row.branch !== 'string' || !row.branch.trim()) buildFail('branch', 'graph row branch is required');
  if (typeof row.plan !== 'string' || !row.plan.trim() || path.isAbsolute(row.plan)
      || row.plan.split(/[\\/]/).includes('..')) buildFail('planPath', 'graph row plan path is invalid');
  if (!Array.isArray(row.files) || !row.files.length
      || row.files.some((file) => typeof file !== 'string' || !file.trim())) {
    buildFail('files', 'graph row files must be an array of paths');
  }
  try { phaseNumber(row.phase); }
  catch (error) { buildFail('phase', error.message.replace(/^deliver-dispatch: /, '')); }
  let branch;
  try { branch = git(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']); }
  catch { buildFail('branch', 'ticket worktree must be on a named branch'); }
  if (branch !== row.branch) buildFail('branch', `worktree branch ${branch} differs from canonical graph branch ${row.branch}`);
  const projectRoot = path.resolve(graphDir, '..', '..');
  const planPath = path.resolve(projectRoot, row.plan);
  if (!isInsidePath(projectRoot, planPath)) buildFail('planPath', 'canonical plan path escapes the project root');
  let planStat;
  try { planStat = fs.lstatSync(planPath); } catch { buildFail('planPath', `canonical plan is unavailable: ${planPath}`); }
  if (!planStat.isFile() || planStat.isSymbolicLink()) buildFail('planPath', 'canonical plan must be a regular file');
  const rawState = readJsonBounded(path.join(graphDir, 'delivery-state.json')) || {};
  const state = object(rawState) && object(rawState.tickets) ? rawState.tickets : rawState;
  const stateRow = object(state) && object(state[args.ticket]) ? state[args.ticket] : {};
  return { worktree, graphDir, graph, row, projectRoot, planPath, stateRow, state, branch };
}

function evidenceInput(worktree, value, field) {
  const candidate = path.resolve(worktree, value);
  let realPath;
  try { realPath = fs.realpathSync(candidate); }
  catch { buildFail(field, `${field} file is unavailable: ${candidate}`); }
  let stat;
  try { stat = fs.lstatSync(candidate); } catch { buildFail(field, `${field} file is unavailable: ${candidate}`); }
  if (!stat.isFile() || stat.isSymbolicLink()) buildFail(field, `${field} must be a regular non-symlink file`);
  if (!realPath.startsWith(fs.realpathSync(worktree) + path.sep)) {
    buildFail(field, `${field} must be inside the ticket worktree; copy the evidence there and rebuild the request`);
  }
  if (!stat.size) buildFail(field, `${field} must be nonempty`);
  if (stat.size > 8 * 1024 * 1024) buildFail(field, `${field} exceeds the 8388608-byte limit`);
  let bytes;
  try { bytes = fs.readFileSync(candidate); } catch { buildFail(field, `${field} file cannot be read: ${candidate}`); }
  const after = fs.lstatSync(candidate);
  if (bytes.length !== stat.size || after.isSymbolicLink() || after.ino !== stat.ino || after.dev !== stat.dev
    || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
    buildFail(field, `${field} changed while its digest was computed`);
  }
  return Object.freeze({ path: realPath, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
}

function validateBuildRequest(role, validator, request) {
  try { return validator(request); }
  catch (error) {
    const message = String(error && error.message || error);
    const field = ['schema', 'role', 'worktree', 'ticket', 'pr', 'signals', 'scope', 'args', 'phase']
      .find((name) => new RegExp(`\\b${name}\\b`, 'i').test(message)) || 'request';
    buildFail(field, `${role} request field ${field} rejected by host validator: ${message}`);
  }
}

// The project root for a planning build with no graph. The project's own `.planning/` may sit
// in the checkout or, for a linked worktree that keeps it untracked, in the repository that
// owns the worktree; take the first of the two that has one.
function graphlessProjectRoot(worktree) {
  const candidates = [];
  try { candidates.push(fs.realpathSync(git(worktree, ['rev-parse', '--show-toplevel']))); } catch { /* not a checkout */ }
  try {
    const common = git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (common) candidates.push(fs.realpathSync(path.dirname(common)));
  } catch { /* no owning repository */ }
  const root = candidates.find((candidate) => fs.existsSync(path.join(candidate, '.planning'))) || candidates[0];
  if (!root) buildFail('worktree', `planning worktree ${worktree} is not inside a git repository`);
  return root;
}

function planningBuildContext(options) {
  const cwd = options.cwd || process.cwd();
  let worktree;
  try { worktree = fs.realpathSync(cwd); }
  catch { buildFail('worktree', `planning worktree ${cwd} does not exist`); }
  const graphDir = resolveBuildGraphDir(worktree, options, { optional: true });
  if (graphDir === null) {
    const projectRoot = graphlessProjectRoot(worktree);
    return {
      worktree, graphless: true, graph: { tickets: {} }, graphRef: null, projectRoot,
      graphDir: path.join(projectRoot, '.planning', 'graph'),
    };
  }
  const graph = readJsonBounded(path.join(graphDir, 'tickets.json'));
  if (!object(graph) || !object(graph.tickets)) {
    buildFail('graph', `canonical ticket graph is invalid: ${path.join(graphDir, 'tickets.json')}`);
  }
  let projectRoot;
  try { projectRoot = fs.realpathSync(path.resolve(graphDir, '..', '..')); }
  catch { buildFail('graph', `canonical project root is unavailable for ${graphDir}`); }
  const graphRef = planningSource(projectRoot, path.relative(projectRoot, path.join(graphDir, 'tickets.json')));
  return { worktree, graphDir, graph, graphRef, projectRoot, graphless: false };
}

function planningSource(projectRoot, relativePath) {
  const file = path.resolve(projectRoot, relativePath);
  if (!isInsidePath(projectRoot, file)) buildFail(relativePath, `planning input escapes the project root: ${file}`);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch { buildFail(relativePath, `required input file is unavailable: ${file}`); }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    buildFail(relativePath, `required input must be a regular non-symlink file: ${file}`);
  }
  if (stat.size > PLANNING_SOURCE_MAX_BYTES) {
    buildFail(relativePath, `required input exceeds the ${PLANNING_SOURCE_MAX_BYTES}-byte limit: ${file}`);
  }
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch { buildFail(relativePath, `required input cannot be read: ${file}`); }
  let after;
  try { after = fs.lstatSync(file); }
  catch { buildFail(relativePath, `required input disappeared while its digest was computed: ${file}`); }
  if (bytes.length !== stat.size || after.dev !== stat.dev || after.ino !== stat.ino
      || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
    buildFail(relativePath, `required input changed while its digest was computed: ${file}`);
  }
  let realPath;
  try { realPath = fs.realpathSync(file); }
  catch { buildFail(relativePath, `required input is unavailable: ${file}`); }
  if (realPath !== file) buildFail(relativePath, `required input resolves through a symlink: ${file}`);
  return Object.freeze({ path: realPath, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
}

function investigationPlanningInputs(projectRoot, invId) {
  if (typeof invId !== 'string' || !/^INV-[A-Za-z0-9-]+$/.test(invId)) {
    buildFail('<INV-id>', `invalid investigation id ${String(invId)}`);
  }
  const invPath = path.join(projectRoot, '.planning', 'investigations', invId);
  let stat;
  try { stat = fs.lstatSync(invPath); }
  catch { buildFail(invId, `investigation directory is unavailable: ${invPath}`); }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    buildFail(invId, `investigation directory must be a regular directory: ${invPath}`);
  }
  let realPath;
  try { realPath = fs.realpathSync(invPath); }
  catch { buildFail(invId, `investigation directory is unavailable: ${invPath}`); }
  if (realPath !== invPath) buildFail(invId, `investigation directory resolves through a symlink: ${invPath}`);
  const sourceRefs = PLANNING_SOURCE_FILES.map((name) => planningSource(projectRoot,
    path.join('.planning', 'investigations', invId, name)));
  return { invPath, sourceRefs };
}

function optionalPlanningSources(projectRoot, relativePaths) {
  return relativePaths.filter((relativePath) => fs.existsSync(path.resolve(projectRoot, relativePath)))
    .map((relativePath) => planningSource(projectRoot, relativePath));
}

function phasePlanningInputs(projectRoot, phase) {
  const phaseRoot = path.join(projectRoot, '.planning', 'phases');
  let names;
  try { names = fs.readdirSync(phaseRoot); }
  catch { return { requiredRefs: [], optionalRefs: [] }; }
  const matches = phaseDirectoryNames(projectRoot, names, phase);
  if (matches.length > 1) buildFail('--phase', `phase ${phase} has more than one planning directory`);
  if (!matches.length) return { requiredRefs: [], optionalRefs: [] };
  const directory = path.join(phaseRoot, matches[0]);
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    buildFail('--phase', `phase ${phase} planning directory must be a regular directory`);
  }
  const phaseRelative = path.relative(projectRoot, directory);
  const refs = (kind) => {
    let name;
    try { name = resolvePhaseArtifact(directory, kind); }
    catch (error) { buildFail('--phase', error.message.replace(/^planning-writer-lease: /, '')); }
    return optionalPlanningSources(projectRoot, name ? [path.join(phaseRelative, name)] : []);
  };
  return { requiredRefs: refs('CONTEXT'), optionalRefs: refs('RESEARCH') };
}

function decompositionPlanningInputs(projectRoot, inputId, phase, { graphless = false } = {}) {
  const shared = optionalPlanningSources(projectRoot, ['.planning/REQUIREMENTS.md', '.planning/ROADMAP.md']);
  const phaseInputs = phasePlanningInputs(projectRoot, phase);
  const graphRefs = graphless ? [] : [planningSource(projectRoot, path.join('.planning', 'graph', 'tickets.json'))];
  if (/^INV-/.test(inputId)) {
    const inputs = investigationPlanningInputs(projectRoot, inputId);
    const invRelative = path.join('.planning', 'investigations', inputId);
    const linkedAdr = linkedAdrPlanningSources(projectRoot, inputs.sourceRefs[0], inputId);
    if (!linkedAdr.length) {
      buildFail(inputId, 'decomposition requires the investigation to link its accepted ADR (adr: in PROBLEM.md)');
    }
    const topLevel = ['RESEARCH.md', 'OPTIONS.md', 'RISKS.md', 'OPEN-QUESTIONS.md', 'SCOPING-NOTES.md', 'PREFLIGHT.md']
      .map((name) => path.join(invRelative, name));
    const researchDirectory = path.join(projectRoot, invRelative, 'research');
    let researchFiles = [];
    try {
      researchFiles = fs.readdirSync(researchDirectory).filter((name) => name.endsWith('.md')).sort()
        .map((name) => path.join(invRelative, 'research', name));
    } catch { /* The accepted investigation may not have a research fan-out yet. */ }
    const requiredRefs = [...inputs.sourceRefs, ...linkedAdr, ...phaseInputs.requiredRefs];
    const optionalRefs = [...optionalPlanningSources(projectRoot, [...topLevel, ...researchFiles]),
      ...shared, ...phaseInputs.optionalRefs, ...graphRefs];
    return { requiredRefs, optionalRefs, sourceRefs: [...requiredRefs, ...optionalRefs], adrRef: linkedAdr[0] };
  }
  const selected = adrPlanningInputs(projectRoot, inputId);
  const requiredRefs = [...selected.sourceRefs, ...phaseInputs.requiredRefs];
  const optionalRefs = [...shared, ...phaseInputs.optionalRefs, ...graphRefs];
  return { requiredRefs, optionalRefs, sourceRefs: [...requiredRefs, ...optionalRefs], adrRef: selected.sourceRefs[0] };
}

function linkedAdrPlanningSources(projectRoot, problemSource, inputId) {
  const content = fs.readFileSync(problemSource.path, 'utf8');
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatter) return [];
  const match = frontmatter[1].match(/^adr:\s*["']?([^\s"']+)["']?\s*$/m);
  if (!match) return [];
  const relative = match[1];
  if (path.isAbsolute(relative) || relative.split(/[\\/]+/).includes('..')
      || !relative.startsWith('.planning/architecture/') || !relative.endsWith('.md')) {
    buildFail(inputId, `linked ADR path is not a repository-relative architecture file: ${relative}`);
  }
  return [planningSource(projectRoot, relative)];
}

function planningSourceRevision(projectRoot) {
  try { return git(projectRoot, ['rev-parse', '--verify', 'HEAD^{commit}']); }
  catch { buildFail('sourceRevision', 'planning source revision cannot be resolved'); }
}

function buildPlanningPacket({ context, role, subject, sourceRefs, requiredRefs, optionalRefs, roleContext }) {
  try {
    return buildContextPacket({
      root: context.projectRoot,
      role,
      subject,
      sourceRevision: planningSourceRevision(context.projectRoot),
      policy: modelPolicy.POLICY,
      policyHash: modelPolicy.POLICY_HASH,
      scope: { files_modified: [] },
      acceptance: [],
      verification: [],
      requiredRefs: (requiredRefs || sourceRefs).map((source) => source.path),
      optionalRefs: (optionalRefs || []).map((source) => source.path),
      selectedBacklogIds: [],
      backlogInventory: 'selected',
      backlogWhySelected: 'No backlog items are selected; the structured planning source references define the launch context.',
      roleContext,
    });
  } catch (error) {
    buildFail('contextPacket', `could not build verified ${role} context packet: ${error.message}`);
  }
}

function packetSourceRefs(context, sourceRefs) {
  return sourceRefs.map((source) => ({
    path: path.relative(context.projectRoot, source.path).split(path.sep).join('/'),
    sha256: source.sha256,
  }));
}

function adrPlanningInputs(projectRoot, adrId) {
  if (typeof adrId !== 'string' || !/^ADR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(adrId)) {
    buildFail('<INV-id|ADR-id>', `invalid planning input id ${String(adrId)}`);
  }
  const architectureDir = path.join(projectRoot, '.planning', 'architecture');
  let names;
  try { names = fs.readdirSync(architectureDir); }
  catch { buildFail(adrId, `architecture directory is unavailable: ${architectureDir}`); }
  const matches = names.filter((name) => name === `${adrId}.md`
    || (name.startsWith(`${adrId}-`) && name.endsWith('.md')));
  if (matches.length !== 1) {
    buildFail(adrId, `expected one architecture input for ${adrId} in ${architectureDir}, found ${matches.length}`);
  }
  const source = planningSource(projectRoot, path.join('.planning', 'architecture', matches[0]));
  const content = fs.readFileSync(source.path, 'utf8');
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const statuses = frontmatter ? frontmatter[1].split(/\r?\n/).filter((line) => /^status\s*:/.test(line)) : [];
  const accepted = statuses.length === 1 && /^status:\s*(?:accepted|"accepted"|'accepted')\s*$/i.test(statuses[0]);
  // Older Nygard ADRs use a Status line rather than frontmatter.
  const legacyStatuses = content.split(/^##\s/m)[0].split(/\r?\n/)
    .filter((line) => /^[-*]?\s*\*{0,2}Status\b/i.test(line));
  const legacyAccepted = !frontmatter && legacyStatuses.length === 1
    && /^[-*]?\s*\*{0,2}Status:?\*{0,2}:?\s*accepted\s*$/i.test(legacyStatuses[0]);
  if (!accepted && !legacyAccepted) buildFail(adrId, 'direct decomposition requires an accepted ADR');
  try {
    const ingest = require('./adr-ingest.cjs');
    ingest.validateAdr(ingest.normalizeAdr(content), source.path);
  }
  catch (error) { buildFail(adrId, `direct decomposition requires ADR decisions: ${error.message}`); }
  return { sourceRefs: [source] };
}

function latestGraphPhase(graph) {
  const phases = Object.values(graph.tickets).map((row) => {
    if (!object(row)) return null;
    try { return phaseNumber(row.phase); } catch { return null; }
  }).filter((phase) => Number.isSafeInteger(phase) && phase > 0);
  if (!phases.length) buildFail('graph', 'canonical ticket graph has no positive phase for the research scope');
  return Math.max(...phases);
}

function planningPrompt({ operation, inputId, phase, sourceRefs }) {
  return [
    `Prepare ${operation} for ${inputId}${phase ? ` in phase ${phase}` : ''}.`,
    'Use the attached verified context packet as the source of truth. Its structured references bind source files to live SHA-256 digests. Use inline source content when present. If a reference marks content as omitted, read its listed path and verify the SHA-256 before relying on it; choose only sources relevant to this planning scope.',
    ...sourceRefs.map((source) => `- ${source.path} (sha256: ${source.sha256})`),
  ].join('\n');
}

function buildPlanningRequest(args, options) {
  const context = planningBuildContext(options);
  if (args.role === 'research') {
    const { invPath, sourceRefs: investigationRefs } = investigationPlanningInputs(context.projectRoot, args.ticket);
    const sourceRefs = [...investigationRefs, ...(context.graphRef ? [context.graphRef] : [])];
    // With no graph yet there is no ticket phase to inherit; the investigation precedes phase 1.
    const phase = args.phase || (context.graphless ? 1 : latestGraphPhase(context.graph));
    const requiredRefs = investigationRefs.filter((source) => ['PROBLEM.md', 'RESEARCH-CONTRACT.md', 'DECISIONS.md']
      .includes(path.basename(source.path)));
    const requiredPaths = new Set(requiredRefs.map((source) => source.path));
    const optionalRefs = sourceRefs.filter((source) => !requiredPaths.has(source.path));
    const prompt = planningPrompt({ operation: 'research', inputId: args.ticket, sourceRefs });
    const repository = repositoryIdentity(context.projectRoot);
    const sourceRevision = planningSourceRevision(context.projectRoot);
    const refs = packetSourceRefs(context, sourceRefs);
    const lines = RESEARCH_LINE_IDS.map((id) => ({
      id,
      label: RESEARCH_LINES[id],
      signals: {},
      contextPacket: buildPlanningPacket({
        context,
        role: 'research',
        subject: `${args.ticket}:${id}`,
        sourceRefs,
        requiredRefs,
        optionalRefs,
        roleContext: {
          problem_statement: `Read ${refs[0].path} (sha256: ${refs[0].sha256}).`,
          source_refs: refs,
        },
      }),
    }));
    if (args.runtime === 'claude') {
      const request = {
        schema: claudeHost.REQUEST_SCHEMA,
        scope: {
          run_id: `deliver-build-research-${crypto.randomUUID()}`,
          ticket: args.ticket,
          phase,
          worktree: context.projectRoot,
        },
        args: {
          invId: args.ticket,
          invPath,
          worktreePath: context.projectRoot,
          referencePath: 'inv-research',
          problemStatement: `Read ${refs[0].path} (sha256: ${refs[0].sha256}).`,
          sourceRefs,
          artifactRoot: path.join(invPath, 'research'),
          artifactPaths: Object.fromEntries(RESEARCH_LINE_IDS.map((id) => [id, path.join(invPath, 'research', `${id}.md`)])),
          sourceRevision,
          repository,
          policyHash: modelPolicy.POLICY_HASH,
          contextPacketRequired: true,
          lines,
        },
      };
      validateBuildRequest(args.role, (value) => claudeHost.validateRequest('investigation-research', value), request);
      return request;
    }
    const packet = buildPlanningPacket({
      context,
      role: 'research',
      subject: args.ticket,
      sourceRefs,
      requiredRefs,
      optionalRefs,
      roleContext: {
        problem_statement: `Read ${refs[0].path} (sha256: ${refs[0].sha256}).`,
        source_refs: refs,
      },
    });
    const request = {
      scope: {
        run_id: `deliver-build-research-${crypto.randomUUID()}`,
        ticket: args.ticket,
        phase,
        worktree: context.projectRoot,
        runtime: 'codex',
        provider: 'openai',
      },
      role: 'research',
      signals: {},
      context: {
        prompt,
        worktreePath: context.projectRoot,
        subject: args.ticket,
        sourceRevision,
        contextPacket: packet,
        contextPacketRequired: true,
        investigation: {
          invId: args.ticket,
          sourceRevision,
          repository,
          policyHash: modelPolicy.POLICY_HASH,
          lines: RESEARCH_LINE_IDS.map((id) => ({ id, signals: {} })),
        },
      },
    };
    validateBuildRequest(args.role, ({ scope: _scope, ...value }) => codexHost.validateArgs(value), request);
    return request;
  }

  const inputs = decompositionPlanningInputs(context.projectRoot, args.ticket, args.phase, { graphless: context.graphless });
  const sourceRefs = inputs.sourceRefs;
  const adr = path.relative(context.projectRoot, inputs.adrRef.path).split(path.sep).join('/');
  const prompt = planningPrompt({
    operation: 'decomposition', inputId: args.ticket, phase: args.phase, sourceRefs,
  });
  if (args.runtime === 'claude') {
    const request = {
      role: 'gsd-planner', phase: args.phase, worktree: context.projectRoot, prompt, signals: {}, adr,
    };
    validateBuildRequest(args.role, (value) => claudeDecomposeHost.canonicalRequest(value), request);
    return request;
  }
  const repository = repositoryIdentity(context.projectRoot);
  const sourceRevision = planningSourceRevision(context.projectRoot);
  const refs = packetSourceRefs(context, sourceRefs);
  let subject;
  try { subject = buildSubject('planning-input', { phase: args.phase, input: args.ticket, repository }); }
  catch (error) { buildFail(args.ticket, error.message); }
  const packet = buildPlanningPacket({
    context,
    role: 'decomposition',
    subject,
    sourceRefs,
    requiredRefs: inputs.requiredRefs,
    optionalRefs: inputs.optionalRefs,
    roleContext: {
      adr_refs: refs.filter((source) => source.path.startsWith('.planning/architecture/')),
      requirements: refs.filter((source) => source.path === '.planning/REQUIREMENTS.md'),
      research_refs: refs.filter((source) => source.path.includes('/research/')
        || source.path.endsWith('-RESEARCH.md')),
      context: { phase: args.phase, input: args.ticket, source_refs: refs },
    },
  });
  const request = {
    scope: {
      run_id: `deliver-build-decomposition-${crypto.randomUUID()}`,
      ticket: subject,
      phase: args.phase,
      worktree: context.projectRoot,
      repository,
      runtime: 'codex',
      provider: 'openai',
    },
    gsd_role: 'gsd-planner',
    prompt,
    signals: {},
    subject,
    sourceRevision,
    contextPacket: packet,
    contextPacketRequired: true,
    adr,
  };
  validateBuildRequest(args.role, ({ scope: _scope, ...value }) => require('./codex-planning-context-host.cjs').requestValue(value, {
    worktreePath: context.projectRoot,
  }), request);
  return request;
}

function driftBase(input, ticket) {
  const { row, state } = input;
  const board = object(state) ? state[ticket] : null;
  const parent = row.primary_parent && object(state) ? state[row.primary_parent] : null;
  if (row.primary_parent && object(parent) && parent.branch === row.pr_base && parent.status === 'pr-open'
      && parent.pr_branch && parent.pr_branch !== parent.branch) {
    try {
      return liveTicketBase({ ticket, requestedBase: row.pr_base, graph: input.graph, state,
        graphDir: input.graphDir, worktree: input.worktree });
    } catch (error) { buildFail('base', error.message); }
  }
  if (row.primary_parent && object(parent) && parent.branch === row.pr_base && parent.status === 'merged') {
    if (typeof parent.merged_into !== 'string' || !parent.merged_into.trim()) {
      buildFail('base', `primary parent ${row.primary_parent} is merged without a destination`);
    }
    const base = mergedParentBase(row, board, parent);
    if (base) return base;
    if (!object(input.graph?.tickets?.[row.primary_parent])) {
      buildFail('base', `primary parent ${row.primary_parent} merged into ${parent.merged_into} outside a proven retired epic`);
    }
    try {
      return liveTicketBase({ ticket, requestedBase: row.pr_base, graph: input.graph, state,
        graphDir: input.graphDir, worktree: input.worktree });
    } catch (error) { buildFail('base', error.message); }
  }
  if (typeof row.pr_base !== 'string' || !row.pr_base.trim()) buildFail('base', 'drift-check needs a canonical graph pr_base');
  return row.primary_parent ? row.pr_base : rootTicketBase(row, board);
}

function buildDriftCheckRequest(args, input, signals) {
  if (args.pr !== undefined) buildFail('--pr', '--pr is not valid for drift-check');
  const expectedBase = driftBase(input, args.ticket);
  const base = resolveBaseRef(input.worktree, expectedBase);
  const scope = { run_id: `deliver-drift-${crypto.randomUUID()}`, ticket: args.ticket,
    phase: phaseNumber(input.row.phase), worktree: input.worktree };
  if (args.runtime === 'codex') {
    const request = { scope: { ...scope, runtime: 'codex', provider: 'openai' }, graph_dir: input.graphDir,
      role: 'drift-check', signals,
      context: { prompt: `Judge whether ticket ${args.ticket}${input.row.title ? ` (${input.row.title})` : ''} still matches the codebase `
        + `before an executor implements its delivered PLAN; its base is ${base}. Read only; change no source file.`,
      plan_sha256: crypto.createHash('sha256').update(fs.readFileSync(input.planPath)).digest('hex') } };
    validateBuildRequest(args.role, ({ scope: _scope, graph_dir: _graphDir, ...value }) => codexHost.validateArgs(value), request);
    return request;
  }
  const selection = pipelineConfig.resolveDispatch({ root: input.projectRoot, runtime: 'claude', role: 'drift-check', signals });
  const request = {
    schema: claudeHost.REQUEST_SCHEMA,
    scope,
    args: {
      tickets: [{ id: args.ticket, planPath: input.planPath, baseRef: base, worktreePath: input.worktree,
        model: selection.model, effort: selection.effort, signals }],
      driftRefPath: 'drift-check',
      baseRef: base,
      recordCmd: `node ${path.join(__dirname, 'drift-record.cjs')}`,
      graphDir: input.graphDir,
    },
  };
  validateBuildRequest(args.role, (value) => claudeHost.validateRequest('drift-gate', value), request);
  return request;
}

function scopeFiles(input, ticket) {
  try { return declaredFiles(input.row, ticket, input.graphDir); }
  catch (error) { return buildFail('files', error.message); }
}

function claudeFixCandidate(args, input, evidence) {
  const isCi = args.role === 'ci-fix';
  const pr = args.pr || input.stateRow.pr;
  if (!Number.isSafeInteger(pr) || pr < 1 || pr !== input.stateRow.pr) buildFail('--pr', 'fix request needs --pr or a canonical delivery-state PR number');
  const base = input.stateRow.base || input.stateRow.pr_base || input.row.pr_base;
  if (typeof base !== 'string' || !base.trim()) buildFail('base', 'fix request needs a canonical delivery-state base');
  return {
    schema: claudeHost.REQUEST_SCHEMA,
    graph_dir: input.graphDir,
    scope: {
      run_id: `deliver-build-${args.role}-${crypto.randomUUID()}`,
      ticket: args.ticket,
      phase: phaseNumber(input.row.phase),
      worktree: input.worktree,
    },
    args: {
      prs: [{
        id: args.ticket,
        pr,
        branch: input.row.branch,
        worktreePath: input.worktree,
        planPath: input.planPath,
        base,
        needsCiFix: isCi,
        needsReviewFix: !isCi,
        signals: buildSignals(input.row),
        repo: input.row.repo || null,
        files_modified: scopeFiles(input, args.ticket),
        ...(isCi ? { failureEvidence: evidence } : { reviewEvidence: evidence }),
        expected_head: git(input.worktree, ['rev-parse', 'HEAD']),
        plan_sha256: crypto.createHash('sha256').update(fs.readFileSync(input.planPath)).digest('hex'),
      }],
    },
  };
}

function codexCandidate(args, input, evidence) {
  return {
    role: args.role,
    signals: buildSignals(input.row),
    context: {
      ticket: args.ticket,
      pr: args.pr || input.stateRow.pr || null,
      worktreePath: input.worktree,
      branch: input.row.branch,
      repository: input.row.repo || null,
      evidence_path: evidence ? evidence.path : null,
      evidence_sha256: evidence ? evidence.sha256 : null,
    },
  };
}

function incompleteHostReason(runtime, role) {
  if (runtime === 'codex' && role === 'arch-review') {
    return 'codex arch-review host contract missing: the released host requires a caller-built prompt and does not derive the graph-bound PR diff and ADR corpus';
  }
  if (runtime === 'codex') {
    const evidence = role === 'ci-fix' ? 'failure' : 'review';
    return `codex ${role} host contract missing: the released host does not bind the graph ticket, PR, and ${evidence} evidence SHA-256 at launch`;
  }
  const evidence = role === 'ci-fix' ? 'failure' : 'review';
  return `claude ${role} host contract missing: fix-round does not authenticate the supplied ${evidence} evidence path and SHA-256 at launch`;
}


function architectureLive(input, pr, options) {
  if (!Number.isSafeInteger(pr) || pr < 1) buildFail('--pr', 'architecture request needs a recorded live PR');
  const live = options.getPullRequest ? options.getPullRequest({ worktree: input.worktree, pr, repo: input.row.repo || null })
    : JSON.parse((options.execFileSync || execFileSync)('gh', ['pr', 'view', String(pr),
      ...(input.row.repo ? ['--repo', input.row.repo] : []), '--json',
      'number,state,headRefName,headRefOid,baseRefName,baseRefOid'], { cwd: input.worktree, encoding: 'utf8', timeout: 30000 }));
  if (live.number !== pr || live.state !== 'OPEN' || live.headRefName !== input.branch
      || live.headRefOid !== git(input.worktree, ['rev-parse', 'HEAD'])) buildFail('--pr', 'live PR identity differs from worktree');
  return live;
}
function requireArchitectureTarget(input, args, options) {
  if (args.pr !== undefined && input.stateRow.pr !== undefined && args.pr !== input.stateRow.pr)
    buildFail('--pr', 'PR differs from the canonical ticket state');
  const { resolveIntegrationBranch, architectureTarget } = require('./architecture-target.cjs');
  const live = architectureLive(input, args.pr || input.stateRow.pr, options);
  const integration = resolveIntegrationBranch({ projectRoot: input.projectRoot, repo: input.row.repo || null,
    defaultBranch: options.defaultBranch, exec: options.execFileSync || execFileSync });
  if (!architectureTarget({ base: live.baseRefName, integrationBranch: integration }).required)
    buildFail('--pr', 'architecture review skipped-by-target');
  return live;
}
function buildPhaseArchitectureRequest(args, options) {
  if (!args.pr) buildFail('--pr', 'phase review requires an explicit integration PR');
  const input = planningBuildContext(options);
  const branch = git(input.worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const repository = repositoryIdentity(input.worktree);
  const repo = args.repo ?? null;
  let row;
  try {
    row = require('./architecture-target.cjs').phaseRows(input.graph, args.phase, repo)[0][1];
  } catch (error) {
    buildFail(args.repo === undefined ? '--phase' : '--repo', error.message);
  }
  const stateRaw = readJsonBounded(path.join(input.graphDir, 'delivery-state.json'));
  const state = stateRaw?.tickets || stateRaw;
  if (!object(state)) buildFail('state', 'canonical phase evidence is unavailable');
  const live = requireArchitectureTarget({ ...input, row, branch, stateRow: {} }, args, options);
  const flow = require('./phase-code-review.cjs');
  const match = flow.matchEpicPullRequest({ graph: input.graph, state, live, repo, phase: args.phase });
  if ((args.role === 'code-review' || args.role === 'arch-review') && match.kind !== 'epic') buildFail('--pr', flow.refusalText(match.kind,
    match.reason || 'this PR is a ticket PR; the phase code review applies only to the phase epic PR',
    { config_path: path.join(input.projectRoot, '.planning/config.json') }));
  const binding = require('./architecture-target.cjs').phaseBinding({ graph: input.graph, state,
    phase: args.phase, repository, repo, branch: match.branch || branch, pr: args.pr, head: live.headRefOid, base: live.baseRefOid });
  require('./architecture-target.cjs').parseSubject('architecture-review', binding.subject);
  if (args.ticket !== binding.phase || (match.kind === 'epic' && binding.phase !== match.phase_dir)) buildFail('<phase>', 'phase selector must name its canonical directory');
  if (args.runtime === 'claude') {
    const request = { schema: claudeRoleHost.REQUEST_SCHEMA, role: args.role,
      worktree: input.worktree, phase: binding.phase, pr: args.pr, repo: binding.repo };
    validateBuildRequest(args.role, claudeRoleHost.parseRequest, request);
    return request;
  }
  const request = { scope: { run_id: `deliver-${args.role}-${crypto.randomUUID()}`, ticket: binding.subject,
    phase: args.phase, worktree: input.worktree, runtime: 'codex', provider: 'openai' },
    graph_dir: input.graphDir, role: args.role, signals: {}, context: { repo: binding.repo } };
  validateBuildRequest(args.role, value => {
    const { scope: _scope, graph_dir: _graphDir, ...launch } = value;
    return codexHost.validateArgs(launch);
  }, request);
  return request;
}

function build(argv, options = {}) {
  const args = parseBuildArgs(argv);
  if (args.graphDir) {
    const effectiveCwd = options.cwd || process.cwd();
    const requestedGraphDir = path.resolve(effectiveCwd, args.graphDir);
    if (options.graphDir && path.resolve(effectiveCwd, options.graphDir) !== requestedGraphDir)
      buildFail('--graph', 'conflicting canonical graph selectors');
    options = { ...options, graphDir: requestedGraphDir };
  }
  if (args.role === 'research' || args.role === 'decomposition') {
    return buildPlanningRequest(args, options);
  }
  if (['arch-review', 'code-review'].includes(args.role) && args.phase) return buildPhaseArchitectureRequest(args, options);
  const input = buildTicketContext(args, options);
  if (['ci-fix', 'review-fix', 'arch-review'].includes(args.role)) {
    const protectedTarget = epicAdmission.targetMode(input.graphDir, args.ticket, input.row, input.stateRow,
      input.worktree, { allowGraphOnly: true }) !== 'legacy';
    if (args.duty) {
      if (!args.graphDir || !protectedTarget) buildFail('--duty', 'a duty requires its explicit protected graph');
      const member = epicAdmission.verifyDuty({ graphDir: input.graphDir, ticket: args.ticket,
        duty: args.duty, action: args.role, worktree: input.worktree }, options);
      if (args.pr && args.pr !== member.pr || input.stateRow.pr !== member.pr) {
        buildFail('--pr', 'the build PR differs from the durable duty');
      }
    } else if (protectedTarget) buildFail('--duty', 'an active or draining ticket requires its verified duty selector');
  }
  if (args.role === 'arch-review') requireArchitectureTarget(input, args, options);
  const signals = buildSignals(input.row);
  if (args.role === 'drift-check') return buildDriftCheckRequest(args, input, signals);
  const evidence = args.failureFile
    ? evidenceInput(input.worktree, args.failureFile, '--failure-file')
    : args.reviewFile ? evidenceInput(input.worktree, args.reviewFile, '--review-file') : null;

  if (args.role === 'arch-review' && args.runtime === 'codex') {
    const request = {
      scope: { run_id: `deliver-arch-${crypto.randomUUID()}`, ticket: args.ticket,
        phase: phaseNumber(input.row.phase), worktree: input.worktree, runtime: 'codex', provider: 'openai' },
      graph_dir: input.graphDir,
      role: 'arch-review', signals: {}, context: {},
    };
    if (args.pr !== undefined && args.pr !== input.stateRow.pr)
      buildFail('--pr', 'PR differs from the canonical ticket state');
    validateBuildRequest(args.role, value => {
      const { scope: _scope, graph_dir: _graphDir, ...launch } = value;
      return codexHost.validateArgs(launch);
    }, request);
    return request;
  }

  if (args.role === 'arch-review' && args.runtime === 'claude') {
    const pr = args.pr || (Number.isSafeInteger(input.stateRow.pr) && input.stateRow.pr > 0
      ? input.stateRow.pr : undefined);
    const request = {
      schema: claudeRoleHost.REQUEST_SCHEMA,
      role: args.role,
      worktree: input.worktree,
      ticket: args.ticket,
      ...(pr ? { pr } : {}),
      ...(Object.keys(signals).length ? { signals } : {}),
    };
    validateBuildRequest(args.role, (value) => claudeRoleHost.parseRequest(value), request);
    return request;
  }

  if (args.runtime === 'claude') {
    const request = claudeFixCandidate(args, input, evidence);
    validateBuildRequest(args.role, (value) => claudeHost.validateRequest('fix-round', value), request);
    return request;
  }

  if (['review-fix', 'ci-fix'].includes(args.role) && args.runtime === 'codex') {
    const pr = args.pr || input.stateRow.pr;
    if (!evidence || !Number.isSafeInteger(pr) || pr < 1 || pr !== input.stateRow.pr)
      buildFail('--pr', `${args.role} requires canonical PR and complete evidence`);
    if (!evidence.path.startsWith(input.worktree + path.sep)) buildFail(args.role === 'ci-fix' ? '--failure-file' : '--review-file', 'evidence escapes worktree');
    const request = { scope: { run_id: 'deliver-' + args.role + '-' + crypto.randomUUID(), ticket: args.ticket,
      phase: phaseNumber(input.row.phase), worktree: input.worktree, runtime: 'codex', provider: 'openai' },
      graph_dir: input.graphDir, role: args.role, signals: {}, context: { pr,
        ...(args.role === 'ci-fix' ? { expected_head: git(input.worktree, ['rev-parse', 'HEAD']) } : {}),
        evidence_path: evidence.path, evidence_sha256: evidence.sha256,
        plan_sha256: crypto.createHash('sha256').update(fs.readFileSync(input.planPath)).digest('hex') } };
    validateBuildRequest(args.role, ({ scope: _scope, graph_dir: _graphDir, ...value }) => codexHost.validateArgs(value), request);
    return request;
  }

  const request = codexCandidate(args, input, evidence);
  validateBuildRequest(args.role, (value) => codexHost.validateArgs(value), request);
  buildFail('host contract', incompleteHostReason(args.runtime, args.role));
}

const EPIC_COMMANDS = {
  'tracker-challenge': { handler: epicAdmission.trackerChallenge, fields: ['stage', 'claim'] },
  'record-tracker': { handler: epicAdmission.recordTracker, fields: ['claim', 'challenge', 'status', 'assignee', 'unknown'] },
  prepare: { handler: epicAdmission.prepare, fields: ['claim', 'runtime'] },
  'confirm-setup': { handler: epicAdmission.confirmSetup, fields: ['claim'] },
  'epic-front': { handler: epicAdmission.scopedFront, fields: [], noTicket: true },
  'claim-reconcile': { handler: epicAdmission.reconcileAttempt, fields: ['claim'], noTicket: true },
  'guard-admit': { handler: epicAdmission.guardAdmit, fields: ['action', 'guard'] },
  'guard-reconcile': { handler: epicAdmission.reconcileAttempt, fields: ['guard'], noTicket: true },
};

function epicArgs(command, argv) {
  const { fields, noTicket } = EPIC_COMMANDS[command];
  const ticket = noTicket ? undefined : argv.shift();
  if (!noTicket && !/^T-\d+-\d+$/i.test(ticket || '')) fail('USAGE', 'an exact ticket selector is required');
  const input = { ticket };
  const allowed = new Set([...fields, 'graph-dir']);
  while (argv.length) {
    const flag = argv.shift();
    const value = argv.shift();
    const key = flag.slice(2);
    if (!flag.startsWith('--') || !allowed.delete(key) || !value || value.startsWith('--')) {
      fail('USAGE', `${command} requires supported, unique flags with a value`);
    }
    input[key === 'graph-dir' ? 'graphDir' : key] = value;
  }
  if (!input.graphDir) fail('USAGE', '--graph-dir is required');
  if (command === 'record-tracker' && (!input.claim || !input.challenge
      || (input.unknown ? input.status || input.assignee : !input.status || !input.assignee))) {
    fail('USAGE', 'record-tracker requires one explicit status and assignee or an unknown reason');
  }
  return input;
}

async function main(argv = process.argv.slice(2), output = process.stdout, options = {}) {
  const command = argv[0];
  const rest = argv.slice(1);
  if (Object.hasOwn(EPIC_COMMANDS, command)) {
    const input = epicArgs(command, rest);
    input.graphDir = resolveLaunchGraphDir({
      worktree: options.cwd || process.cwd(), explicitGraphDir: input.graphDir,
    });
    const result = await EPIC_COMMANDS[command].handler(input, options);
    output.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  if (command === 'build') {
    const request = build(rest, options);
    output.write(`${JSON.stringify(request)}\n`);
    return 0;
  }
  if (command === 'launch') {
    const result = await launch(rest, options);
    output.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  if (command === 'status') {
    const id = flagValue(rest, '--dispatch');
    if (!id) fail('USAGE', 'usage: deliver-dispatch.cjs status --dispatch <id>');
    const result = statusOnce(id, options);
    output.write(`${JSON.stringify(result)}\n`);
    return result.status === 'exited-failed' ? 1 : result.status === 'lost' ? 2 : 0;
  }
  if (command === 'wait') {
    const id = flagValue(rest, '--dispatch');
    if (!id) fail('USAGE', 'usage: deliver-dispatch.cjs wait --dispatch <id> [--timeout-ms n]');
    const timeoutMs = Number(flagValue(rest, '--timeout-ms'));
    const result = await waitOnce(id, { ...options, ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}) });
    output.write(`${JSON.stringify(result)}\n`);
    return result.exit_code;
  }
  if (command === 'aggregate-pr') {
    const result = await aggregatePr(rest, options);
    if (options.aggregateNumber) {
      if (result.state === 'superseded') {
        process.stderr.write('aggregate revision changed during readiness and the PR was observed as a draft\n');
        return 1;
      }
      if (result.state === 'pending') return 1;
      if (result.pr) output.write(`${result.pr}\n`);
      if (result.state === 'no-diff') process.stderr.write('no-diff-yet: open the epic PR after the first ticket lands\n');
      return 0;
    }
    output.write(`${JSON.stringify(result)}\n`);
    return rest[0] !== 'reconcile' && result.state === 'superseded' ? 1 : 0;
  }
  if (command === 'publish' || command === 'publish-reconcile') {
    const result = command === 'publish' ? await publish(rest, options) : await reconcilePublication(rest, options);
    output.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  return fail('USAGE', 'usage: deliver-dispatch.cjs build|launch|status|wait|publish|publish-reconcile|aggregate-pr ...');
}

module.exports = Object.freeze({
  ROLE_BUCKETS,
  buildSignals,
  contextReadPaths,
  resolveLaunchGraphDir,
  buildExecutorPacket,
  buildClaudeExecutorRequest,
  buildCodexExecutorRequest,
  parseBuildArgs,
  build,
  loadTicket,
  publicationScopePins,
  phaseNumber,
  sentinelRoundPrs,
  launch,
  statusOnce,
  waitOnce,
  publish,
  priorEpochPublicationVersion: 1,
  aggregatePr,
  aggregateCreatePinsVersion: 1,
  aggregateReadyIntent,
  bindingReference,
  containedIn, landedParent, livePullRequest,
  checkPullRequest,
  epicOwnerRequired,
  verifyAggregateSubmission,
  verifyPublicationSubmission,
  PDF_REVIEW_SKIP,
  PDF_REVIEW_SKIP_DESCRIPTION,
  pidLive,
  dispatchStateDir,
  main,
});

// @contract: deliver-dispatch has no --preflight, so a hint names the delivery host of the requested runtime.
function dispatchHintHost() {
  const runtime = flagValue(process.argv.slice(2), '--runtime');
  return Object.hasOwn(DELIVERY_HOSTS, runtime) ? DELIVERY_HOSTS[runtime] : '';
}

if (require.main === module) {
  const shellAggregate = process.argv[2] === 'aggregate-pr-number';
  const args = shellAggregate ? ['aggregate-pr', ...process.argv.slice(3)] : process.argv.slice(2);
  main(args, process.stdout, { aggregateNumber: shellAggregate }).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : error}\n`);
    if (error && typeof error.code === 'string' && error.code !== 'PREFLIGHT_REFUSED') process.stderr.write(`${hintForError(error, dispatchHintHost())}\n`);
    process.exitCode = error && error.exitCode === 2 ? 2 : 1;
  });
}
