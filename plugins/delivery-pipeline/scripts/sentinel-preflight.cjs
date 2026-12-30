#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { withPreflightGitLock } = require('./lock.cjs');
const { timeoutFromEnv } = require('./command-runner.cjs');
const { createRepositoryEffectStore } = require('./run-store.cjs');
const { authorizeGuardRef, baseProtectedByOther, commonDirectory, repositoryAndRoot, reserveGuardRef, settleGuardRef,
  shellQuote, verifyGuard } = require('./epic-admission.cjs');

const OUTPUT_MAX_BYTES = 256 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,240}$/;
const FETCH_OVERRIDES = ['fetch.bundleURI=', 'fetch.writeCommitGraph=false'];
const GIT_OVERRIDES = ['maintenance.auto=false', 'gc.auto=0', 'submodule.recurse=false',
  'rerere.enabled=false', 'core.fsmonitor=false'];
const INDIRECT_GIT_ENV = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_CONFIG',
  'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_EXEC_PATH'];

function refuse(message, code = 'PREFLIGHT_REFUSED') {
  const error = new Error(`sentinel-preflight: ${message}`);
  error.code = code;
  throw error;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeBranch(value, label) {
  if (typeof value !== 'string' || !BRANCH_RE.test(value) || value.startsWith('-')
      || value.includes('..') || value.endsWith('/')) {
    refuse(`${label} is not a safe Git branch`, 'INVALID_BRANCH');
  }
  return value;
}

function operationEnv(input = process.env) {
  if (INDIRECT_GIT_ENV.some(key => input[key])) refuse('Git environment redirects the protected operation');
  const controls = [...GIT_OVERRIDES, ...FETCH_OVERRIDES];
  return { ...input, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_PARAMETERS: [input.GIT_CONFIG_PARAMETERS, ...controls.map(shellQuote)].filter(Boolean).join(' ') };
}

function withProcessGitControls(preflight, params) {
  const prior = process.env.GIT_CONFIG_PARAMETERS;
  process.env.GIT_CONFIG_PARAMETERS = operationEnv().GIT_CONFIG_PARAMETERS;
  try { return preflight(params); }
  finally {
    if (prior === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
    else process.env.GIT_CONFIG_PARAMETERS = prior;
  }
}

function gitArgs(cwd, args, fetch) {
  const controls = fetch ? [...GIT_OVERRIDES, ...FETCH_OVERRIDES] : GIT_OVERRIDES;
  return ['-C', cwd, ...controls.flatMap(value => ['-c', value]), ...args];
}

function runGit(cwd, args, env = operationEnv(), { fetch = false } = {}) {
  return execFileSync('git', gitArgs(cwd, args, fetch),
    { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: OUTPUT_MAX_BYTES });
}

function git(cwd, args, env) {
  return runGit(cwd, args, env).trim();
}

// @invariant: never trim porcelain status — a leading space in the 2-char code is meaningful.
function gitStatusLines(cwd, args, env) {
  return runGit(cwd, args, env);
}

function tryRevParse(cwd, ref, env) {
  try { return git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], env); } catch { return null; }
}

function currentBranch(cwd, env) {
  try { return git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env); } catch { return null; }
}

function retryCommand(worktree, base, graphDir, guard, ticket) {
  const graph = '--graph-dir ' + shellQuote(graphDir);
  if (guard) {
    const dispatch = 'node ' + shellQuote(path.join(__dirname, 'deliver-dispatch.cjs'));
    return `${dispatch} guard-reconcile --guard ${shellQuote(guard.guard)} ${graph} && ${dispatch} launch --runtime ${guard.runtime} --ticket ${guard.ticket} --role pr-sentinel ${graph}`;
  }
  return `node ${shellQuote(__filename)} --worktree ${shellQuote(worktree)} --base ${shellQuote(base)} ${graph}${ticket ? ` --ticket ${shellQuote(ticket)}` : ''}`;
}

function assertFetchControls(worktree, env) {
  const version = /^git version 2\.(\d+)\./.exec(git(worktree, ['version'], env));
  if (!version || Number(version[1]) < 43) refuse('Git version cannot verify fetch controls');
  for (const [key, value, type] of [['fetch.bundleURI', ''], ['fetch.writeCommitGraph', 'false', '--bool'],
    ['maintenance.auto', 'false', '--bool'], ['gc.auto', '0', '--int']]) {
    const args = ['config', '--null', ...(type ? [type] : []), '--get', key];
    if (runGit(worktree, args, env, { fetch: true }) !== value + '\0') {
      refuse(`cannot verify the effective ${key} setting`);
    }
  }
}

function fetchBase(worktree, base, destination, env, target, retry, writeGit) {
  assertFetchControls(worktree, env);
  const timeoutMs = timeoutFromEnv('SHIPYARD_PREFLIGHT_FETCH_TIMEOUT_MS', GIT_TIMEOUT_MS, GIT_TIMEOUT_MS);
  const transport = target.slug ? [] : ['--upload-pack=git -c maintenance.auto=false -c gc.auto=0 upload-pack'];
  try {
    writeGit(['fetch', '--no-auto-maintenance', '--refmap=', '--no-prune', '--no-prune-tags',
      '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', ...transport,
      'origin', `refs/heads/${base}:${destination}`], { fetch: true, timeoutMs });
  } catch (error) {
    const outcome = error.code === 'ETIMEDOUT' ? 'timed out' : 'failed';
    const failure = new Error(`sentinel-preflight: fetch of ${base} from origin ${outcome}. Retry through ${retry}`);
    failure.code = 'BASE_FETCH_FAILED';
    failure.uncertainGit = error.uncertainGit;
    throw failure;
  }
}

function exactRefOid(worktree, ref, env) {
  return git(worktree, ['for-each-ref', '--format=%(refname) %(objectname)', ref], env)
    .split('\n').find(line => line.startsWith(ref + ' '))?.slice(ref.length + 1) ?? null;
}

function fetchGuardedBase(worktree, base, scratch, pin, env, target, retry, writeGit) {
  if (exactRefOid(worktree, scratch, env) !== null) refuse('the reserved fetch ref already exists');
  fetchBase(worktree, base, scratch, env, target, retry, writeGit);
  const fetched = exactRefOid(worktree, scratch, env);
  try {
    if (fetched !== pin || tryRevParse(worktree, scratch, env) !== pin) {
      refuse('the authorized base changed during fetch; reconcile the guard');
    }
    return fetched;
  } finally {
    if (fetched) writeGit(['update-ref', '--no-deref', '-d', scratch, fetched]);
  }
}

// @invariant: fast-forward a checked-out base with merge --ff-only, not update-ref, or the tree goes stale.
function fastForward(worktree, base, graphDir, targetOid, env, authorize, guardedRetry, writeGit) {
  const recovery = legacy => guardedRetry ? `retry through ${guardedRetry}` : legacy;
  const local = tryRevParse(worktree, `refs/heads/${base}`, env);
  if (local === null || local === targetOid) return targetOid;
  let ancestor = false;
  try { git(worktree, ['merge-base', '--is-ancestor', local, targetOid], env); ancestor = true; } catch { ancestor = false; }
  if (!ancestor) {
    refuse(`local ${base} (${local}) has diverged from origin/${base} (${targetOid}); `
      + recovery(`run: git -C ${worktree} branch -f ${base} origin/${base} to discard the local-only commits, `
        + `or rebase them first: git -C ${worktree} rebase origin/${base} ${base}`), 'BASE_DIVERGED');
  }
  authorize();
  if (currentBranch(worktree, env) === base) {
    try {
      restoreProjection(worktree, graphDir, env, local, targetOid, writeGit);
      writeGit(['-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-edit', targetOid]);
    } catch {
      refuse(`checked-out local ${base} could not be fast-forwarded to ${targetOid}; `
        + recovery(`run: git -C ${worktree} merge --ff-only ${targetOid}`), 'BASE_DIVERGED');
    }
    return targetOid;
  }
  const checkedOut = git(worktree, ['worktree', 'list', '--porcelain'], env).split('\n')
    .includes(`branch refs/heads/${base}`);
  if (checkedOut) refuse('the base is checked out in another worktree' + (guardedRetry ? `; ${recovery('')}` : ''), 'BASE_DIVERGED');
  try {
    writeGit(['update-ref', `refs/heads/${base}`, targetOid, local]);
  } catch {
    refuse(`local ${base} could not be fast-forwarded from ${local} to ${targetOid}; `
      + recovery(`run: git -C ${worktree} update-ref refs/heads/${base} ${targetOid} ${local}`), 'BASE_DIVERGED');
  }
  return targetOid;
}

function statusEntries(worktree, env) {
  const fields = gitStatusLines(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], env).split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    if (!fields[i]) continue;
    const status = fields[i].slice(0, 2);
    entries.push({ status, path: fields[i].slice(3) });
    if (/[RC]/.test(status)) entries.push({ status, path: fields[++i] });
  }
  return entries;
}

// @security: only an unstaged change that equals the sync's own output is tolerated; anything unproven refuses.
function projectionDrift(worktree, graphDir, env, entries) {
  const modified = entries.filter((entry) => entry.status === ' M' && entry.path.startsWith('.planning/'));
  if (!modified.length) return new Set();
  let intact;
  try { intact = require('./gsd-sync.cjs').intactGeneratedFiles(graphDir); } catch { return new Set(); }
  const top = git(worktree, ['rev-parse', '--show-toplevel'], env);
  return new Set(modified.filter((entry) => intact.has(path.join(top, entry.path))).map((entry) => entry.path));
}

// @invariant: intact drift the incoming commits touch is restored before the merge; the next sync rewrites it.
function restoreProjection(worktree, graphDir, env, from, to, writeGit) {
  const drift = projectionDrift(worktree, graphDir, env, statusEntries(worktree, env));
  if (!drift.size) return;
  const incoming = gitStatusLines(worktree, ['diff', '--name-only', '--no-renames', '-z', from, to], env).split('\0');
  const paths = incoming.filter((file) => drift.has(file)).map((file) => `:(top,literal)${file}`);
  if (paths.length) writeGit(['-c', 'core.hooksPath=/dev/null', 'checkout', '--', ...paths]);
}

// @invariant: untracked files and intact projection drift are exempt; keepLocal also exempts edits outside .planning/.
function assertNotDirty(worktree, graphDir, env, keepLocal) {
  const tracked = statusEntries(worktree, env).filter((entry) => entry.status !== '??'
    && (!keepLocal || entry.path.startsWith('.planning/')));
  const tolerated = projectionDrift(worktree, graphDir, env, tracked);
  const dirty = tracked.filter((entry) => !tolerated.has(entry.path));
  if (dirty.length) {
    const graph = dirty.filter((entry) => entry.path.startsWith('.planning/graph/'));
    const state = graph.filter((entry) => !/^\.planning\/graph\/tickets\.(json|yaml)$/.test(entry.path));
    const hint = state.length
      ? "stop tracking the runtime state, keeping tickets.*: git rm -r --cached -- .planning/graph ':!.planning/graph/tickets.json' ':!.planning/graph/tickets.yaml', then commit the removal"
      : graph.length ? 'tickets.json|yaml are your own edits (the sync no longer commits them): commit or discard them' : 'commit, stash or discard them';
    refuse(`tracked files are dirty: ${dirty.map((entry) => entry.path).join(', ')}; `
      + `run: git -C ${worktree} status; ${hint}`, 'WORKTREE_DIRTY');
  }
}

function defaultRun(file, args, options) {
  return execFileSync(file, args,
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: OUTPUT_MAX_BYTES, ...options });
}

function runSync(projectRoot, graphDir, run, env) {
  const scriptPath = path.join(__dirname, 'state-sync.cjs');
  const executor = typeof run === 'function' ? run : defaultRun;
  try {
    executor(process.execPath, [scriptPath, '--graph', graphDir], { cwd: projectRoot, env });
  } catch (error) {
    const detail = String(error && error.message ? error.message : error).trim().slice(0, 400);
    refuse(`state-sync failed${detail && typeof run === 'function' ? `: ${detail}` : ''}; run: (cd ${shellQuote(projectRoot)} && node ${shellQuote(scriptPath)} --graph ${shellQuote(graphDir)})`, 'STATE_SYNC_FAILED');
  }
}

function assertLegacyRef(worktree, base, graphDir, env, ticket) {
  const target = repositoryAndRoot(worktree, env);
  const shared = createRepositoryEffectStore().read();
  const covers = resources => resources.some(resource => resource.repository === target.repository && (
    resource.kind === 'ref' && [`refs/heads/${base}`, `refs/remotes/origin/${base}`].includes(resource.value)
    || resource.kind === 'ticket' && resource.value === ticket
  ));
  const graphRepository = commonDirectory(graphDir, env);
  if (baseProtectedByOther(shared, target.repository, base)
      || Object.values(shared.protections).some(marker => covers(marker.targets)
      || marker.identity.repository === graphRepository && (!ticket || marker.identity.graph_dir === graphDir
        && marker.targets.some(resource => resource.kind === 'ticket' && resource.value === ticket)))
      || Object.values(shared.intents).some(entry => entry.status !== 'settled' && covers(entry.resources))) {
    refuse('the checkout or exact base requires an authenticated guard selector');
  }
  return target;
}

function authorizedBase(params, worktree, base, graphDir, env, member, guard, updateLocal) {
  const retry = retryCommand(worktree, base, graphDir, guard, member?.ticket);
  const input = { graphDir, guard: guard?.guard, worktree, base, ticket: member?.ticket };
  const options = { ...params, env };
  let effect;
  const authorize = () => {
    if (guard) return authorizeGuardRef({ ...input, effect }, options).target;
    try { return assertLegacyRef(worktree, base, graphDir, env, member?.ticket); }
    catch (error) {
      if (error.code === 'PREFLIGHT_REFUSED') throw error;
      refuse(`could not verify the origin of ${base}; retry through ${retry}`, 'BASE_FETCH_FAILED');
    }
  };
  const target = authorize();
  const authorizeCurrent = () => {
    const current = authorize();
    if (current.common !== target.common || current.repository !== target.repository) {
      refuse('the repository changed during preflight');
    }
    return current;
  };
  let disposition = 'not_applied';
  try {
    if (guard) effect = reserveGuardRef(input, options);
    return withPreflightGitLock(worktree, target.common, mutate => {
      const writeGit = (args, { fetch = false, timeoutMs = GIT_TIMEOUT_MS } = {}) =>
        mutate(gitArgs(worktree, args, fetch), { env, timeoutMs, maxBuffer: OUTPUT_MAX_BYTES });
      const current = authorizeCurrent();
      git(worktree, ['check-ref-format', `refs/heads/${base}`], env);
      const tracking = `refs/remotes/origin/${base}`;
      let oid;
      if (guard) {
        const previous = exactRefOid(worktree, tracking, env);
        try {
          oid = fetchGuardedBase(worktree, base, `refs/shipyard/preflight/${effect}`, member.base_oid, env, current, retry, writeGit);
        } catch (error) {
          if (error.uncertainGit) disposition = null;
          throw error;
        }
        authorizeCurrent();
        disposition = null;
        writeGit(['update-ref', '--no-deref', tracking, oid, previous ?? '0'.repeat(oid.length)]);
      } else {
        fetchBase(worktree, base, tracking, env, current, retry, writeGit);
        oid = git(worktree, ['rev-parse', '--verify', `${tracking}^{commit}`], env);
      }
      if (updateLocal) fastForward(worktree, base, graphDir, oid, env, authorizeCurrent, guard ? retry : null, writeGit);
      disposition = 'applied';
      return oid;
    });
  } finally {
    if (effect && disposition) settleGuardRef({ ...input, effect, disposition }, options);
  }
}

function preflightSingle(params) {
  if (!object(params)) refuse('preflight requires an options object', 'USAGE');
  if (typeof params.worktree !== 'string' || !params.worktree) refuse('--worktree is required', 'USAGE');
  if (typeof params.graphDir !== 'string' || !params.graphDir) refuse('--graph-dir is required', 'USAGE');
  const worktree = fs.realpathSync(params.worktree);
  const base = safeBranch(params.base, 'base branch');
  const graphDir = fs.realpathSync(params.graphDir);
  const projectRoot = path.resolve(graphDir, '..', '..');
  const env = operationEnv({ ...process.env, ...params.env });
  const guard = params.guard ? verifyGuard({ graphDir, guard: params.guard }, { ...params, env }) : null;
  const member = guard?.members.find(row => row.checkout === worktree && row.base === base
    && (!params.ticket || params.ticket === row.ticket));
  if (guard && !member) refuse('the singleton preflight target is outside the guard');
  if (!guard && env.SHIPYARD_EPIC_BINDING) refuse('a bound preflight requires an authenticated guard selector');
  const legacy = !guard && { ticket: params.ticket };
  if (legacy && commonDirectory(worktree, env) !== commonDirectory(graphDir, env)) {
    const state = JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state.json'), 'utf8'));
    if (!params.ticket || resolveForeignRoot(params.ticket, state[params.ticket]?.repo, state) !== worktree
        || (state[params.ticket]?.pr_base || state[params.ticket]?.base) !== base) {
      refuse('a foreign preflight requires a verified ticket checkout and base');
    }
    legacy.foreign = true;
  }
  if (guard) assertNotDirty(worktree, graphDir, env, false);
  const baseOid = authorizedBase(params, worktree, base, graphDir, env, member || legacy, guard, !(member || legacy)?.foreign);
  runSync(projectRoot, graphDir, params.run, guard ? { ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(guard.binding) } : env);
  if (guard) verifyGuard({ graphDir, guard: guard.guard }, { ...params, env });
  assertNotDirty(worktree, graphDir, env, !guard && params.keepLocal === true);
  return { base_oid: baseOid, synced: true };
}

function resolveForeignRoot(ticket, repo, state) {
  const entry = object(state[ticket]) ? state[ticket] : null;
  const resolution = entry && object(entry.repo_resolution) ? entry.repo_resolution : null;
  if (!resolution || resolution.executable !== true
      || typeof resolution.repository_root !== 'string' || !resolution.repository_root) {
    const reason = resolution && typeof resolution.reason === 'string' && resolution.reason
      ? resolution.reason : 'no executable repo_resolution recorded by state-sync';
    refuse(`${ticket} repository ${repo} has no executable checkout (${reason}); `
      + `set pipeline.repos["${repo}"] in .planning/config.json`, 'REPO_UNRESOLVED');
  }
  return path.resolve(resolution.repository_root);
}

function preflightGroup(params) {
  if (!object(params)) refuse('preflightRound requires an options object', 'USAGE');
  if (typeof params.projectWorktree !== 'string' || !params.projectWorktree) refuse('--worktree is required', 'USAGE');
  if (typeof params.graphDir !== 'string' || !params.graphDir) refuse('--graph-dir is required', 'USAGE');
  const projectWt = fs.realpathSync(params.projectWorktree);
  const resolvedGraphDir = fs.realpathSync(params.graphDir);
  const projectRoot = path.resolve(resolvedGraphDir, '..', '..');
  const env = operationEnv({ ...process.env, ...params.env });
  if (params.guard && params.prs !== undefined) refuse('the guard supplies its committed PR set');
  const guard = params.guard ? verifyGuard({ graphDir: resolvedGraphDir, guard: params.guard }, { ...params, env }) : null;
  if (guard && projectWt !== projectRoot) refuse('guard round requires the canonical phase checkout');
  if (!guard && env.SHIPYARD_EPIC_BINDING) refuse('a bound preflight requires an authenticated guard selector');
  const prs = guard?.members || params.prs;
  if (!Array.isArray(prs) || !prs.length) refuse('prs must be a non-empty array', 'USAGE');
  const statePath = path.join(resolvedGraphDir, 'delivery-state.json');
  let state = {};
  if (fs.existsSync(statePath)) {
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { refuse('delivery state is not valid JSON'); }
  }
  if (!object(state)) refuse('delivery state must be a JSON object');

  const repos = [];
  const fetched = new Set();
  const declared = guard ? null : JSON.parse(fs.readFileSync(path.join(resolvedGraphDir, 'tickets.json'), 'utf8')).tickets;
  const targets = [];
  for (const pr of prs) {
    if (!object(pr) || typeof pr.ticket !== 'string' || !pr.ticket) refuse('each round PR requires a ticket id', 'USAGE');
    const repo = guard ? (pr.foreign ? pr.slug : null) : pr.repo || null;
    const base = safeBranch(pr.base, `${pr.ticket} base`);
    if (declared && (!Object.hasOwn(declared, pr.ticket) || (declared[pr.ticket].repo || null) !== repo
        || base !== (state[pr.ticket]?.pr_base || state[pr.ticket]?.base || declared[pr.ticket].pr_base))) {
      refuse('legacy round target differs from the canonical ticket and base');
    }
    const root = guard ? pr.checkout : repo ? resolveForeignRoot(pr.ticket, repo, state) : projectWt;
    if (!guard) assertLegacyRef(root, base, resolvedGraphDir, env, pr.ticket);
    targets.push({ pr, repo, base, root });
  }

  if (guard) assertNotDirty(projectWt, resolvedGraphDir, env, false);
  for (const { pr, repo, base, root } of targets) {
    const key = `${commonDirectory(root, env)}\u0000${base}`;
    if (fetched.has(key)) continue;
    fetched.add(key);

    const baseOid = authorizedBase(params, root, base, resolvedGraphDir, env, pr, guard, !repo);
    repos.push({ repo, root, base, base_oid: baseOid });
  }

  runSync(projectRoot, resolvedGraphDir, params.run,
    guard ? { ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(guard.binding) } : env);
  if (guard) verifyGuard({ graphDir: resolvedGraphDir, guard: guard.guard }, { ...params, env });
  assertNotDirty(projectWt, resolvedGraphDir, env, !guard && params.keepLocal === true);
  return { repos, synced: true };
}

function preflight(params) {
  return withProcessGitControls(preflightSingle, params);
}

function preflightRound(params) {
  return withProcessGitControls(preflightGroup, params);
}

function parseArgs(argv) {
  const out = {};
  const names = {
    '--worktree': 'worktree', '--base': 'base', '--graph-dir': 'graphDir', '--prs-file': 'prsFile',
    '--guard': 'guard', '--ticket': 'ticket',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') { out.json = true; continue; }
    if (arg === '--round') { out.round = true; continue; }
    if (!names[arg]) refuse(`unknown argument ${arg}`, 'USAGE');
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) refuse(`${arg} requires a value`, 'USAGE');
    out[names[arg]] = value;
    index += 1;
  }
  return out;
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
    let result;
    if (args.round) {
      if (!args.graphDir || !args.worktree) refuse('--graph-dir and --worktree are required for --round', 'USAGE');
      if (!args.guard && !args.prsFile) refuse('--guard or --prs-file is required for --round', 'USAGE');
      const prs = args.prsFile ? JSON.parse(fs.readFileSync(args.prsFile, 'utf8')) : undefined;
      result = preflightRound({ projectWorktree: args.worktree, graphDir: args.graphDir, guard: args.guard, prs });
    } else {
      if (!args.worktree || !args.base || !args.graphDir) {
        refuse('--worktree, --base and --graph-dir are required', 'USAGE');
      }
      result = preflight(args);
    }
    process.stdout.write(args.json ? `${JSON.stringify(result)}\n` : `preflight ok: ${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    const message = String(error.message || error).slice(0, 2000);
    if (args && args.json) process.stdout.write(`${JSON.stringify({ ok: false, code: error.code || 'ERROR', error: message })}\n`);
    else process.stderr.write(`${message}\n`);
    return error.code === 'USAGE' ? 2 : 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { preflight, preflightRound, main };
