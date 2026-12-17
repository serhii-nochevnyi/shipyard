'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { computeSignature } = require('./failure-signature.cjs');
const { CHECK_FIELDS, stateBucket, runIdOf } = require('./check-state.cjs');
const { resolveBaseRef } = require('./graph-dir.cjs');
const { repositoryIdentity, GIT_SCOPE_KEYS } = require('./architecture-target.cjs');

const LIMITS = Object.freeze({ locator: 256, log: 256 * 1024, page: 2 * 1024 * 1024, pages: 10 });
const RED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
const id = value => Number.isSafeInteger(value) && value > 0;
const repoName = value => typeof value === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function refuseFor(message, role = 'ci-fix') {
  const error = new Error(role + ': ' + message);
  error.code = role === 'review-fix' ? 'REVIEW_FIX_SUBJECT_CHANGED' : 'CI_FIX_SUBJECT_CHANGED';
  throw error;
}
function readEvidence(file, expected, worktree, role, maxBytes = 8 * 1024 * 1024) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.startsWith(worktree + path.sep)
      || !/^[0-9a-f]{64}$/.test(expected || '')) refuseFor('canonical evidence path and SHA256 required', role);
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || fs.realpathSync(file) !== file
        || before.size < 1 || before.size > maxBytes) refuseFor('evidence must be a bounded regular file inside worktree', role);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size)
      refuseFor('evidence changed before open', role);
    const bytes = Buffer.alloc(before.size + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== before.size) refuseFor('evidence changed during read', role);
    const content = bytes.subarray(0, count);
    const after = fs.fstatSync(fd), current = fs.lstatSync(file);
    if ([after, current].some(stat => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => stat[key] !== before[key]))
        || digest(content) !== expected) refuseFor('evidence changed', role);
    return Object.freeze({ path: file, sha256: expected, dev: before.dev, ino: before.ino,
      text: content.toString('utf8') });
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function locatorFor(evidence) {
  // @security: Reject duplicate locator keys before JSON.parse can collapse them.
  if (!/^\s*\{\s*(?:"check_run_id"\s*:\s*[1-9]\d*\s*,\s*"job_id"|"job_id"\s*:\s*[1-9]\d*\s*,\s*"check_run_id")\s*:\s*[1-9]\d*\s*\}\s*$/.test(evidence.text))
    refuseFor('expected a JSON locator with only check_run_id and job_id');
  let locator;
  try { locator = JSON.parse(evidence.text); } catch { refuseFor('invalid CI locator JSON'); }
  if (!id(locator.check_run_id) || !id(locator.job_id)) refuseFor('CI locator ids must be positive safe integers');
  return locator;
}

function provider(worktree, options, refuse) {
  const run = options.execFileSync || execFileSync;
  const deadline = Date.now() + 90000;
  function read(args, { maxBuffer = LIMITS.page, raw = false, checks = false } = {}) {
    const timeout = Math.min(30000, deadline - Date.now());
    if (timeout <= 0) refuse('GitHub observation timed out');
    let bytes;
    try {
      bytes = run('gh', args, { cwd: worktree, timeout, maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      // @contract: gh pr checks can return valid JSON with a red or pending exit status.
      if (!checks || ![1, 8].includes(error.status) || error.signal || error.code) refuse('GitHub observation unavailable');
      bytes = error.stdout;
    }
    const value = Buffer.from(bytes || '');
    if (value.length < 1 || value.length > maxBuffer) refuse('GitHub response exceeds the available evidence bounds');
    if (raw) return value;
    try { return JSON.parse(value.toString('utf8')); } catch { refuse('GitHub response is not complete JSON'); }
  }

  function api(endpoint, options) {
    return read(['api', endpoint, '--hostname', 'github.com'], options);
  }
  function all(endpoint, field, query = '') {
    const rows = [];
    let total;
    for (let page = 1; page <= LIMITS.pages; page++) {
      const result = api(endpoint + '?per_page=100&page=' + page + query);
      const batch = result?.[field];
      if (!Number.isSafeInteger(result?.total_count) || result.total_count < 0
          || result.total_count > LIMITS.pages * 100 || !Array.isArray(batch) || batch.length > 100
          || (total !== undefined && total !== result.total_count))
        refuse('GitHub metadata pagination is inconsistent or exceeds its bound');
      total = result.total_count;
      rows.push(...batch);
      if (rows.length === total) {
        if (rows.some(row => !id(row?.id)) || new Set(rows.map(row => row.id)).size !== rows.length)
          refuse('GitHub metadata contains missing or duplicate identities');
        return rows;
      }
      if (rows.length > total || batch.length !== 100) refuse('GitHub metadata pagination is incomplete');
    }
    refuse('GitHub metadata pagination exceeds its bound');
  }
  return { read, api, all };
}

function observeFailure(gh, repo, pr, head, locator, refuse) {
  const prefix = 'repos/' + repo;
  const checks = gh.read(['pr', 'checks', String(pr), '--repo', 'github.com/' + repo, '--json', CHECK_FIELDS], { checks: true });
  const exact = gh.all(prefix + '/commits/' + head + '/check-runs', 'check_runs', '&filter=all');
  const check = exact.find(row => row.id === locator.check_run_id);
  const links = typeof check?.details_url === 'string' && check.details_url.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/);
  const runId = Number(links?.[2]);
  if (!check || !Array.isArray(checks) || check.head_sha !== head || check.app?.slug !== 'github-actions'
      || check.status !== 'completed' || !RED.has(check.conclusion) || !id(check.check_suite?.id)
      || typeof check.name !== 'string' || !check.name.trim() || check.name.length > 512
      || links?.[1].toLowerCase() !== repo.toLowerCase() || !id(runId) || Number(links?.[3]) !== locator.job_id)
    refuse('selected check does not identify this red Actions job at the exact head');
  const named = checks.filter(row => row?.name === check.name);
  const live = named[0];
  if (named.length !== 1 || stateBucket(live) !== 'fail' || live.link !== check.details_url
      || runIdOf(live) !== String(runId) || String(live.state).toLowerCase() !== check.conclusion)
    refuse('selected check is absent, ambiguous or superseded on the live PR');
  const started = Date.parse(check.started_at);
  if (!Number.isFinite(started) || exact.some(row => row.id !== check.id && row.name === check.name
    && !(Date.parse(row.started_at) < started))) refuse('exact-head check is ambiguous or superseded');

  const endpoint = prefix + '/actions/runs/' + runId;
  const run = gh.api(endpoint);
  if (run?.id !== runId || run.head_sha !== head || run.check_suite_id !== check.check_suite.id
      || run.repository?.full_name?.toLowerCase() !== repo.toLowerCase() || !id(run.run_attempt)) refuse('Actions run is unavailable, unrelated or still in progress');
  const jobs = gh.all(endpoint + '/attempts/' + run.run_attempt + '/jobs', 'jobs');
  const job = jobs.find(row => row.id === locator.job_id);
  const checkUrl = 'https://api.github.com/' + prefix.toLowerCase() + '/check-runs/' + check.id;
  if (!job || job.run_id !== runId || job.head_sha !== head || job.status !== 'completed'
      || job.conclusion !== check.conclusion || job.check_run_url?.toLowerCase() !== checkUrl
      || jobs.filter(row => row.check_run_url?.toLowerCase() === checkUrl).length !== 1)
    refuse('Actions job is unavailable, unrelated or superseded in the current attempt');

  const bytes = gh.api(prefix + '/actions/jobs/' + job.id + '/logs', { raw: true, maxBuffer: LIMITS.log });
  const confirmedRun = gh.api(endpoint);
  if (confirmedRun?.id !== runId || confirmedRun.head_sha !== head || confirmedRun.check_suite_id !== check.check_suite.id
      || confirmedRun.run_attempt !== run.run_attempt
      || confirmedRun.repository?.full_name?.toLowerCase() !== repo.toLowerCase())
    refuse('Actions attempt changed during job log authentication');
  const text = bytes.toString('utf8');
  if (Buffer.byteLength(JSON.stringify(text)) > LIMITS.log * 2) refuse('job diagnostics cannot fit the native prompt');
  const failure = computeSignature(text, check.name);
  return Object.freeze({ check_run_id: check.id, check_name: check.name, check_suite_id: check.check_suite.id,
    conclusion: check.conclusion, run_id: runId, run_attempt: run.run_attempt, job_id: job.id,
    log_sha256: digest(bytes), ...failure, text });
}

function canonicalRepository(git, gh, options, refuse) {
  function fromRemote(url) {
    return url.match(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i)?.[1];
  }
  let fetchUrl, pushUrls;
  try {
    fetchUrl = git(['remote', 'get-url', 'origin']);
    pushUrls = git(['remote', 'get-url', '--push', '--all', 'origin']).split('\n');
  } catch {
    if (options.getPullRequest && options.execFileSync)
      return gh.read(['repo', 'view', '--json', 'nameWithOwner'])?.nameWithOwner;
    refuse('canonical GitHub origin is unavailable');
  }
  const repo = fromRemote(fetchUrl);
  if (!repoName(repo) || pushUrls.length !== 1 || fromRemote(pushUrls[0])?.toLowerCase() !== repo.toLowerCase())
    refuse('GitHub fetch and push repositories must agree with the selected origin');
  return repo.toLowerCase();
}

function gitReader(worktree, raw) {
  const gitEnv = { ...process.env };
  if (raw) Object.assign(gitEnv, { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '', GIT_NO_LAZY_FETCH: '1' });
  for (const key of GIT_SCOPE_KEYS) delete gitEnv[key];
  return args => execFileSync('git', ['-C', worktree, ...args],
    { encoding: 'utf8', env: gitEnv, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function codexPullRequest(gh, options, { worktree, pr, repo, branch }, refuse) {
  const live = options.getPullRequest ? options.getPullRequest({ worktree, pr, repo })
    : gh.read(['pr', 'view', String(pr), '--repo', 'github.com/' + repo, '--json',
      'number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository,url']);
  if (live?.number !== pr || live.state !== 'OPEN' || live.headRefName !== branch
      || (options.getPullRequest ? live.isCrossRepository === true
        : live.isCrossRepository !== false || live.url?.toLowerCase() !== ('https://github.com/' + repo + '/pull/' + pr).toLowerCase()))
    refuse('live OPEN PR differs');
  return live;
}

function prepareSubject({ graphDir, ticket, worktree, pr, expected_head, plan_sha256, evidence_path, evidence_sha256, role = 'ci-fix' },
  options, codex, scopeOnly = false) {
  const refuse = message => refuseFor(message, role);
  const git = gitReader(worktree, codex);
  if (fs.realpathSync(worktree) !== worktree || git(['rev-parse', '--show-toplevel']) !== worktree) refuse('worktree differs');
  const graphFile = path.join(graphDir, 'tickets.json');
  const graphBytes = fs.readFileSync(graphFile);
  const row = JSON.parse(graphBytes).tickets?.[ticket];
  const boardFile = path.join(graphDir, 'delivery-state.json');
  const boardKey = () => {
    const raw = JSON.parse(fs.readFileSync(boardFile));
    const board = (raw.tickets || raw)[ticket];
    return { pr: board?.pr, branch: board?.branch, base: board?.base || row?.pr_base };
  };
  const board = boardKey();
  if (!row || !id(pr) || board.pr !== pr || board.branch !== row.branch
      || git(['symbolic-ref', '--short', 'HEAD']) !== row.branch) refuse('ticket or canonical PR differs');
  const project = path.resolve(graphDir, '../..');
  const planPath = path.resolve(project, row.plan);
  if (!planPath.startsWith(project + path.sep) || fs.realpathSync(planPath) !== planPath
      || !fs.lstatSync(planPath).isFile() || !/^[0-9a-f]{64}$/.test(plan_sha256 || '')
      || digest(fs.readFileSync(planPath)) !== plan_sha256) refuse('PLAN changed');
  const head = git(['rev-parse', 'HEAD']);
  if (!/^[0-9a-f]{40}$/.test(expected_head || '') || head !== (options.expectedLocalHead || expected_head)) refuse('HEAD changed');
  const base = board.base;
  const baseRef = codex ? resolveBaseRef(worktree, base) : null;
  const baseHead = codex ? git(['rev-parse', '--verify', baseRef + '^{commit}']) : null;
  const codexEvidence = codex && !scopeOnly
    ? readEvidence(evidence_path, evidence_sha256, worktree, role, LIMITS.locator) : null;
  const gh = provider(worktree, options, refuse);
  const repository = codex ? repositoryIdentity(worktree) : null;
  const repo = codex ? canonicalRepository(git, gh, options, refuse) : row.repo || null;
  if (codex && (!repoName(repo) || (row.repo && (!repoName(row.repo) || row.repo.toLowerCase() !== repo.toLowerCase()))))
    refuse('canonical GitHub repository differs');

  const readLive = () => {
    if (codex) return codexPullRequest(gh, options, { worktree, pr, repo, branch: row.branch }, refuse);
    if (options.getPullRequest) return options.getPullRequest({ worktree, pr, repo });
    return JSON.parse((options.execFileSync || execFileSync)('gh', ['pr', 'view', String(pr),
      ...(repo ? ['--repo', repo] : []), '--json', 'number,state,headRefName,headRefOid,baseRefName'],
    { cwd: worktree, encoding: 'utf8', timeout: 30000 }));
  };
  const assertLive = live => {
    if (live?.number !== pr || live.state !== 'OPEN' || live.headRefName !== row.branch
        || live.headRefOid !== expected_head || live.baseRefName !== base
        || (codex && live.baseRefOid !== baseHead))
      refuse('live OPEN PR differs');
  };
  assertLive(readLive());
  const evidence = codex ? codexEvidence : readEvidence(evidence_path, evidence_sha256, worktree, role);
  const failure = codex && !scopeOnly ? observeFailure(gh, repo, pr, expected_head, locatorFor(evidence), refuse) : null;
  if (failure) assertLive(readLive());
  if (git(['rev-parse', 'HEAD']) !== head || git(['symbolic-ref', '--short', 'HEAD']) !== row.branch
      || (codex && git(['rev-parse', '--verify', baseRef + '^{commit}']) !== baseHead)
      || digest(fs.readFileSync(planPath)) !== plan_sha256 || digest(fs.readFileSync(graphFile)) !== digest(graphBytes)
      || JSON.stringify(boardKey()) !== JSON.stringify(board)) refuse('canonical inputs changed during live PR authentication');
  if (!codex) return Object.freeze({ ticket, pr, worktree, head: expected_head, base, plan_sha256,
    graph_sha256: digest(graphBytes), evidence });
  return Object.freeze({ repository, repo, ticket, pr, worktree, branch: row.branch, head: expected_head,
    base, base_head: baseHead, plan_path: planPath, plan_sha256, graph_dir: graphDir,
    graph_sha256: digest(graphBytes), evidence, failure });
}
function prepare(selector, options = {}) {
  return prepareSubject(selector, options, false);
}
function prepareCodex(selector, options = {}) {
  return prepareSubject(selector, options, true);
}
function assertUnchanged(selector, prepared, current) {
  if (JSON.stringify(current) !== JSON.stringify(prepared)) refuseFor('launch subject changed', selector.role);
}
function recheck(selector, prepared, options) {
  assertUnchanged(selector, prepared, prepare(selector, options));
}
function recheckCodex(selector, prepared, options) {
  assertUnchanged(selector, prepared, prepareCodex(selector, options));
}
function readCodexScope(selector, options) {
  return prepareSubject(selector, options, true, true);
}
function recheckCodexScope(selector, { evidence, failure, ...prepared }, options) {
  assertUnchanged(selector, { ...prepared, evidence: null, failure: null },
    readCodexScope(selector, options));
}
function observeCodexPublication(original, commit, options = {}) {
  const refuse = message => refuseFor(message);
  const git = gitReader(original.worktree, true);
  const gh = provider(original.worktree, options, refuse);
  if (repositoryIdentity(original.worktree) !== original.repository
      || canonicalRepository(git, gh, options, refuse) !== original.repo
      || git(['symbolic-ref', '--short', 'HEAD']) !== original.branch || git(['rev-parse', 'HEAD']) !== commit)
    refuse('signed resulting head belongs to a different CI publication subject');
  const live = codexPullRequest(gh, options, original, refuse);
  if (typeof live.baseRefName !== 'string' || !live.baseRefName
      || !/^[0-9a-f]{40}$/.test(live.baseRefOid || ''))
    refuse('live OPEN PR has incomplete base metadata');
  if (live.headRefOid === commit) return true;
  if (live.headRefOid === original.head) return false;
  refuse('live OPEN PR differs from the original CI publication heads');
}
module.exports = { prepare, recheck, prepareCodex, recheckCodex, readCodexScope, recheckCodexScope, observeCodexPublication, readEvidence };
