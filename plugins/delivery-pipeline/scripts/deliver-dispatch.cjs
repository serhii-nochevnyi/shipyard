#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

const { computeFront } = require('./front.cjs');
const { resolveGraphDir, resolveBaseRef } = require('./graph-dir.cjs');
const { mergedParentBase, rootTicketBase } = require('./ticket-base.cjs');
const { ensureDependencies } = require('./worktree-deps.cjs');
const { assertCanonicalGraph } = require('./plan-delivery.cjs');
const claudeHost = require('./claude-delivery-host.cjs');
const claudeDecomposeHost = require('./claude-decompose-host.cjs');
const { phaseDirectoryNames, resolvePhaseArtifact } = require('./planning-writer-lease.cjs');
const codexHost = require('./codex-delivery-host.cjs');
const claudeRoleHost = require('./claude-role-host.cjs');
const sentinelPreflight = require('./sentinel-preflight.cjs');
const prHygiene = require('./pr-hygiene.cjs');
const { recordPr } = require('./pr-ledger.cjs');
const { buildContextPacket } = require('./context-packet.cjs');
const modelPolicy = require('./model-policy.cjs');
const pipelineConfig = require('./pipeline-config.cjs');
const runWaker = require('./run-waker.cjs');
const { repositoryIdentity, buildSubject } = require('./architecture-target.cjs');
const epicAdmission = require('./epic-admission.cjs');

const { preflight, emitPreflight, launchEnvironment, resolveHostEnvironment } = require('./runtime-context.cjs');
const { hintForError } = require('./refusal-hints.cjs');
const DELIVERY_HOSTS = Object.freeze({ codex: 'codex-delivery-host.cjs', claude: 'claude-delivery-host.cjs' });
// @contract: epic-flow PRs (base is the epic or a same-epic parent branch) carry pdf-review:skip, ensured pre-push.
const PDF_REVIEW_SKIP = 'pdf-review:skip';
const PDF_REVIEW_SKIP_DESCRIPTION = 'Shipyard epic-flow PR: pdf-review runs only with the operator\'s consent';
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
  if (row.critical === true) signals.critical = true;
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

function buildExecutorPacket({ worktreePath, row, id, planPath, planSha256, planInWorktree, sourceRevision, planText }) {
  const scope = { files_modified: row.files || [] };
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
        + 'within its files_modified, and run its Verification commands to green.',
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
    front = (options.computeFront || computeFront)(graph.tickets, state, options.frontOptions || {});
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
      preflightFn({
        projectWorktree: worktreePath, graphDir,
        ...(guard ? { guard: guard.guard, env: launchEnv, observePr: options.observePr }
          : { prs: sentinelRoundPrs(graph.tickets, state, front), env: launchEnv }),
        ...(options.preflightRun ? { run: options.preflightRun } : {}),
      });
    } catch (error) {
      releaseCapacity?.();
      throw error;
    }
    if (guard) epicAdmission.verifyGuard({ graphDir, guard: guard.guard }, options);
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

  const packet = buildExecutorPacket({
    worktreePath, row, id: args.ticket, planPath, planSha256, planInWorktree, sourceRevision,
    planText: planBytes.toString('utf8'),
  });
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

function execStep(file, args, cwd) {
  return execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
}

function publish(argv, options = {}) {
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
  const repoArgs = board.repo ? ['--repo', board.repo] : [];
  const checkout = object(board.repo_resolution) && board.repo_resolution.repository_root;
  if (board.repo && !checkout) fail('PUBLISH_REFUSED', `ticket ${ticket} belongs to ${board.repo} but no checkout of it is resolved`);
  const root = checkout || path.resolve(graphDir, '..', '..');
  const projectRoot = path.resolve(graphDir, '..', '..');
  const step = (name, file, args) => {
    try { return (options.run || execStep)(file, args, worktree); } catch (error) {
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
  if (row.primary_parent && base === row.epic) script('base-merge', [ticket, ...gate, '--graph', graphDir]);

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
  try { recordPr({ graphDir, ticket, number, head: branch, repo: board.repo }); } catch (error) {
    fail('PUBLISH_REFUSED', `PR #${number} is already open; ledger not recorded: ${error.message}`);
  }
  step(`reviewers reinit (PR #${number} is already open and recorded)`, process.execPath, [path.join(__dirname, 'reviewers.cjs'), 'reinit', String(number), ...repoArgs]);
  return { ticket, pr: number, head: branch, base, url, evidence: evidenceFile };
}

function ensureLabel(step, label, description, repoArgs) {
  const listed = step(`label ${label}`, 'gh', ['label', 'list', '--json', 'name', '--limit', '1000', ...repoArgs]);
  let names;
  try { names = JSON.parse(listed).map((entry) => entry.name); } catch (error) {
    return fail('PUBLISH_REFUSED', `label ${label} refused: gh label list returned no label list: ${String(listed).trim() || error.message}`);
  }
  if (!names.includes(label)) step(`label ${label}`, 'gh', ['label', 'create', label, '--description', description, '--color', 'ededed', ...repoArgs]);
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
  if (row.primary_parent && object(parent) && parent.branch === row.pr_base && parent.status === 'merged') {
    if (typeof parent.merged_into !== 'string' || !parent.merged_into.trim()) {
      buildFail('base', `primary parent ${row.primary_parent} is merged without a destination`);
    }
    const base = mergedParentBase(row, board, parent);
    if (!base) buildFail('base', `primary parent ${row.primary_parent} merged into ${parent.merged_into} outside a proven retired epic`);
    return base;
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
        files_modified: input.row.files,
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
      files_modified: input.row.files,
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
  if (args.role === 'code-review' && match.kind !== 'epic') buildFail('--pr', flow.refusalText(match.kind,
    match.reason || 'this PR is a ticket PR; the phase code review applies only to the phase epic PR',
    { config_path: path.join(input.projectRoot, '.planning/config.json') }));
  if (args.role === 'arch-review') {
    const gate = flow.evaluateGate({ phase: args.phase, pr: args.pr, worktree: input.worktree,
      graphDir: input.graphDir, repo, live }, options);
    if (!gate.ok) buildFail('--pr', gate.message, gate.state === 'limit' ? 'CODE_REVIEW_ROUND_LIMIT' : undefined);
  }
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
  if (command === 'publish') {
    output.write(`${JSON.stringify(publish(rest, options))}\n`);
    return 0;
  }
  return fail('USAGE', 'usage: deliver-dispatch.cjs build|launch|status|wait|publish ...');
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
  phaseNumber,
  sentinelRoundPrs,
  launch,
  statusOnce,
  waitOnce,
  publish,
  PDF_REVIEW_SKIP,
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
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error && error.message ? error.message : error}\n`);
    if (error && typeof error.code === 'string' && error.code !== 'PREFLIGHT_REFUSED') process.stderr.write(`${hintForError(error, dispatchHintHost())}\n`);
    process.exitCode = error && error.exitCode === 2 ? 2 : 1;
  });
}
