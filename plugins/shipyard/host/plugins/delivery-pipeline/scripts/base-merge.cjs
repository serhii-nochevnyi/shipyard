#!/usr/bin/env node
'use strict';

// base-merge.cjs — bring a moved base into a ticket branch, resolving the
// mechanical half of the conflicts and leaving only the real ones.
//
//   base-merge.cjs <ticket> --worktree <path> --base <ref> [--json] [--no-fetch]
//
// WHY MERGE AND NOT REBASE. A ticket branch with an open PR has been pushed, so
// rebasing it is a force-push — which resets review threads and can erase a
// commit the sentinel or a reviewer pushed between our read and our write. In a
// cascade that is not one force-push but one per parent that squashes into the
// epic. And the history a rebase protects does not survive: ticket PRs land with
// `--squash`, so the epic gets one commit per ticket regardless.
//
// The merge is also the actual FIX, not a way around one. The problem after a
// parent squash-merges is a stale merge base: GitHub computes a PR's diff with
// three dots, so a lagging base makes the PR appear to contain other people's
// changes. Merging the base in moves the merge base forward, and the diff
// narrows to this ticket's own work again.
//
// THE CONFLICT RULE, and why it is mechanical. After a squash-merge the parent's
// commits are not ancestors of the epic (new SHA, same content), so a child
// still carrying them conflicts on every file the parent touched. Judgement is
// not needed for most of it:
//
//   * conflict in a file the ticket does NOT declare → take the BASE's edition.
//     The ticket does not own that file; its side is a stale snapshot.
//   * conflict in a file the ticket DOES declare → a real conflict. Left alone
//     for an agent or a human.
//
// Keying on `files_modified` rather than on "this file is not mine" is what
// makes the rule safe: a child that legitimately edits a file its parent also
// touched will have DECLARED it, so the conflict lands in the second branch and
// nothing of its work is discarded. That protection is only as good as the
// matcher — an inexact "does this declaration own this path" put a declared file
// in the FIRST branch and discarded exactly the work the rule exists to protect,
// so ownership is answered by path-owner.cjs and by nothing local to this file.
//
const fs = require('fs');
const os = require('node:os');
const path = require('path');
const { spawnSync } = require('child_process');
const crypto = require('node:crypto');
const { scopeBase } = require('./diamond-parents.cjs');
const { gitGuardStatus, withRepairGitLock, writeAtomic } = require('./lock.cjs');
const admission = require('./epic-admission.cjs');
const { createRepositoryEffectStore, epicKey, intentKey, resourceKey } = require('./run-store.cjs');
const { bindEpic, bindEffectTarget, bindRemotePrTarget, createRunController, digest, effectProcessPresent, runEffectCommand } = require('./run-controller.cjs');

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EXACT_OPTIONS = ['expect-pr', 'expect-head', 'expect-base-oid'];
const RAW_GIT = Object.freeze({ GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '', GIT_NO_LAZY_FETCH: '1' });
const PRE_PR_STAGES = ['pre-pr-merge', 'pre-pr-reconcile'];
const REPAIR_DUTIES = new Set(['ci-fix', 'review-fix', 'finalize', 'merge']);
const SETTLING_STAGES = ['merge', 'reconcile'];
const PROBE_REFUSAL = /requires a durable repair result|no verified merge reservation/;
const UNPUBLISHED = 'refs/shipyard/unpublished/';
const UNFINISHED = ['MERGE_HEAD', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
const GIT_CONTROLS = ['maintenance.auto=false', 'gc.auto=0', 'submodule.recurse=false', 'core.fsmonitor=false', 'rerere.enabled=false', 'receive.autogc=false'];
const FETCH_CONTROLS = ['fetch.bundleURI=', 'fetch.writeCommitGraph=false'];
const RELOCK_MS = 10000;
const MAX_PLAN_BYTES = 8 * 1024 * 1024;
const FETCH_FLAGS = ['--no-auto-maintenance', '--refmap=', '--no-prune', '--no-prune-tags',
  '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules'];
const LOCAL_UPLOAD = '--upload-pack=git -c maintenance.auto=false -c gc.auto=0 upload-pack';
const LOCAL_RECEIVE = '--receive-pack=git -c maintenance.auto=false -c gc.auto=0 -c receive.autogc=false receive-pack';

function requireFact(condition, message) {
  if (!condition) throw new Error(message);
}

function gitEnvironment(input = process.env) {
  requireFact(!['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_CONFIG',
    'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_EXEC_PATH'].some(key => input[key]),
  'Git environment redirects the repair target');
  return { ...input, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_PARAMETERS: [input.GIT_CONFIG_PARAMETERS, ...[...GIT_CONTROLS, ...FETCH_CONTROLS]
      .map(admission.shellQuote)].filter(Boolean).join(' ') };
}

function gitArgs(worktree, args, fetch = false) {
  return ['-C', worktree, ...[...GIT_CONTROLS, ...(fetch ? FETCH_CONTROLS : [])]
    .flatMap(setting => ['-c', setting]), ...args];
}

function gitProbe(worktree, args, env = gitEnvironment(), fetch = false) {
  const result = spawnSync('git', gitArgs(worktree, args, fetch),
    { env, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  requireFact(result.status === 0, `git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function isolatedFetch(repo, source, destination, env) {
  const version = /^git version 2\.(\d+)\./.exec(gitProbe(repo.root, ['version'], env));
  requireFact(version && Number(version[1]) >= 43, 'Git version cannot verify fetch controls');
  for (const [key, expected, type] of [['fetch.bundleURI', ''], ['fetch.writeCommitGraph', 'false', '--bool'],
    ['maintenance.auto', 'false', '--bool'], ['gc.auto', '0', '--int']]) {
    const actual = gitProbe(repo.root, ['config', '--null', ...(type ? [type] : []), '--get', key], env, true);
    requireFact(actual === expected + '\0', `cannot verify the effective ${key} setting`);
  }
  return ['fetch', ...FETCH_FLAGS, ...(!repo.slug ? [LOCAL_UPLOAD] : []), 'origin', `${source}:${destination}`];
}

function remoteOid(repo, branch, env) {
  const ref = `refs/heads/${branch}`;
  const raw = gitProbe(repo.root, ['ls-remote', '--refs', ...(!repo.slug ? [LOCAL_UPLOAD] : []), 'origin', ref], env);
  if (!raw) return null;
  const [oid, name, extra] = raw.trimEnd().split(/\s+/);
  requireFact(OID.test(oid) && name === ref && extra === undefined, 'origin did not identify one exact ref');
  return oid;
}

function ghProbe(cwd, args, maxBuffer = 16 * 1024 * 1024) {
  const env = { ...process.env, GH_HOST: 'github.com' };
  delete env.GH_REPO;
  const result = spawnSync('gh', args, { cwd, env, encoding: 'utf8', timeout: 30000, maxBuffer });
  requireFact(!result.error && result.status === 0, `GitHub evidence unavailable: ${result.error?.message || result.stderr?.trim()}`);
  return result.stdout.trim();
}

// @contract: a reported base counts when it is the pinned base or its ancestor; unreadable ancestry refuses.
function includesBase(root, slug, pinned, reported) {
  if (!OID.test(pinned || '') || !OID.test(reported || '')) return false;
  if (reported === pinned) return true;
  const local = args => spawnSync('git', gitArgs(root, args),
    { env: { ...gitEnvironment(), ...RAW_GIT }, encoding: 'utf8', timeout: 30000 });
  const { status } = local(['merge-base', '--is-ancestor', reported, pinned]);
  if (status === 0) return true;
  // @contract: a shallow clone cannot disprove ancestry, so only a complete one makes a local refusal final.
  if (status === 1 && local(['rev-parse', '--is-shallow-repository']).stdout?.trim() === 'false') return false;
  if (!slug) return false;
  try {
    const compared = JSON.parse(ghProbe(root, ['api', `repos/${slug}/compare/${reported}...${pinned}`]));
    return ['ahead', 'identical'].includes(compared?.status) && compared.merge_base_commit?.sha === reported;
  } catch { return false; }
}

const FULL_HISTORY_BUFFER = 256 * 1024 * 1024;

function listPulls(cwd, repo) {
  const pages = JSON.parse(ghProbe(cwd, ['api', '--method', 'GET', `repos/${repo}/pulls`, '--raw-field', 'state=all',
    '--raw-field', 'per_page=100', '--paginate', '--slurp'], FULL_HISTORY_BUFFER));
  requireFact(Array.isArray(pages) && pages.length && pages.every(Array.isArray), 'complete PR discovery is unavailable');
  const pulls = pages.flat();
  requireFact(new Set(pulls.map(row => row?.number)).size === pulls.length && pulls.every(row =>
    Number.isSafeInteger(row?.number) && row.number > 0 && ['open', 'closed'].includes(row.state)
      && typeof row.head?.ref === 'string' && typeof row.base?.ref === 'string'
      && typeof row.title === 'string' && (row.body === null || typeof row.body === 'string')
      && row.base?.repo?.full_name?.toLowerCase() === repo.toLowerCase()), 'ambiguous or incomplete PR discovery');
  return pulls;
}

function ticketPulls(cwd, repo, ticket, branches, numbers = [], marker) {
  return listPulls(cwd, repo).filter(row => numbers.includes(row.number) || branches.includes(row.head.ref)
    || row.head.ref.startsWith(`ticket/${ticket}-`) || row.title.startsWith(`${ticket}:`)
    || row.title.startsWith(`[${ticket}]`) || row.body?.split('\n').includes(`Ticket: ${ticket}`)
    || marker && row.body?.split('\n').includes(marker));
}

function livePull(cwd, repo, pr) {
  const { livePullRequest, checkPullRequest } = require('./deliver-dispatch.cjs');
  const live = livePullRequest((_file, args) => ghProbe(cwd, args), repo, pr);
  return checkPullRequest(live, { repo, branch: live.head.ref, head: live.head.sha, base: live.base.ref, baseOid: live.base.sha });
}

function readBoard(graphDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state.json'), 'utf8'));
    return data.tickets || data;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

function refAuthority(repo, base, binding, except) {
  const shared = createRepositoryEffectStore().read();
  const key = binding && epicKey(binding);
  const names = [`refs/heads/${base}`, `refs/remotes/origin/${base}`];
  requireFact(!admission.baseProtectedByOther(shared, repo.repository, base, key)
    && !Object.entries(shared.intents).some(([id, claim]) => id !== except && claim.status !== 'settled'
      && claim.resources.some(resource => resource.repository === repo.repository && resource.kind === 'ref'
        && names.includes(resource.value))), 'the base is protected by another owner or outstanding effect');
}

function gitLifetime(repo, operation, callback) {
  return withRepairGitLock(repo.root, repo.common, operation, register => callback(async (args, {
    fetch = false, env = gitEnvironment(), authorize,
  }) => {
    let group;
    try {
      const out = await runEffectCommand('git', gitArgs(repo.root, args, fetch), { cwd: repo.root, env,
        authorize(pid) {
          register(pid);
          group = pid;
          authorize();
        },
      });
      return { status: 0, out: out.trim(), raw: out, err: '' };
    } catch (error) {
      if (!Number.isInteger(error.status) || error.signal || group && effectProcessPresent(-group)) throw error;
      return { status: error.status, out: (error.stdout || '').trim(), raw: error.stdout || '', err: (error.stderr || '').trim() };
    }
  }));
}

async function relock(repo, operation, callback) {
  const until = Date.now() + RELOCK_MS;
  for (;;) {
    let entered = false;
    try { return await gitLifetime(repo, operation, run => { entered = true; return callback(run); }); }
    catch (error) {
      if (entered) throw error;
      if (!['GIT_GUARD_HELD', 'GIT_CONTROL_BUSY'].includes(error.code) || Date.now() >= until) {
        throw new Error(`the Git lock was not retaken after verification; nothing was recorded or pushed: ${error.message}`);
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

function verificationStateRoot() {
  return path.join(fs.realpathSync(os.userInfo().homedir), '.local', 'state', 'shipyard', 'delivery-effects');
}

// @contract: returns null when nothing is runnable; a named PLAN that cannot be read refuses.
function verificationPlan(graph, row) {
  const named = row.plan || row.file;
  if (!named) return null;
  const project = path.resolve(graph, '../..');
  let planText;
  try {
    const file = path.resolve(project, named);
    const stat = fs.lstatSync(file);
    requireFact(stat.isFile() && stat.size <= MAX_PLAN_BYTES, 'it is not a bounded regular file');
    planText = fs.readFileSync(file, 'utf8');
  } catch (error) { throw new Error(`the ticket PLAN ${named} cannot be read: ${error.message}`); }
  if (!require('./host-verification.cjs').planCommands(planText).length) return null;
  return { project, planText, planSha256: crypto.createHash('sha256').update(planText).digest('hex') };
}

// @security: counts only an authenticated record of the same subject and PLAN, every command passed on this tree.
function passingEvidence(stateRoot, evidence, { ticket, planSha256, tree }) {
  if (!/^[0-9a-f]{64}$/.test(evidence || '')) return false;
  const { readEvidence } = require('./host-verification.cjs');
  const record = readEvidence(path.join(stateRoot, 'verification', `${evidence}.json`), evidence);
  return Boolean(record && record.ticket === ticket && record.plan_sha256 === planSha256
    && record.verification === 'configured' && record.results.length
    && record.results.every(result => result.outcome === 'passed' && result.tree_after === tree));
}

// @security: same allow-list, admission, grant and scoped tree as the delivery hosts' verification.
function verifyMergedCommit({ plan, head, tree, ticket, row, worktree, declared }) {
  const { loadConfig, repoValue } = require('./pipeline-config.cjs');
  const { resolveSandboxGrant, ticketRepoSlug } = require('./executor-sandbox.cjs');
  const { verifyPlan, failureExcerpt, delimitedOutput } = require('./host-verification.cjs');
  const { scopedTree } = require('./delivery-commit-finalizer.cjs');
  const stateRoot = verificationStateRoot();
  let evidence;
  try {
    const config = loadConfig(plan.project);
    requireFact(config.valid !== false, `the project verification configuration is invalid: ${config.error?.message}`);
    requireFact(scopedTree({ worktree, expectedHead: head, files_modified: declared }).tree === tree,
      'the worktree differs from the merged commit');
    const grant = resolveSandboxGrant(config, { repo: ticketRepoSlug(row, worktree), layer: 'verifier', readOnly: false,
      worktree, protectedPaths: [require('./role-artifact.cjs').archiveAuthorityNamespace(true),
        require('./phase-code-review.cjs').publicationsRoot()] });
    evidence = verifyPlan({ planText: plan.planText, planSha256: plan.planSha256, ticket, worktree, stateRoot, grant,
      allowList: repoValue(config, 'verification_commands', row.repo || null), expectedHead: head,
      files_modified: declared }).digest;
    requireFact(passingEvidence(stateRoot, evidence, { ticket, planSha256: plan.planSha256, tree }),
      'the passing run does not cover the merged tree');
  } catch (error) {
    const output = delimitedOutput(failureExcerpt(stateRoot, error.evidence_digest));
    throw new Error(`verification of merged commit ${head} failed, nothing was recorded or pushed: ${error.message}`
      + (output ? `\n${output}` : ''));
  }
  return { verification_evidence: evidence, merged_tree: tree };
}

// @contract: a duty report lies between the base the duty was issued for and the repaired base.
function dutyIncludes(root, slug, issued, repaired, reported) {
  return reported === issued || includesBase(root, slug, repaired, reported) && includesBase(root, slug, reported, issued);
}

function currentDuty(controller, owner, id, ticket, kinds, subject, { historical = false, architecture } = {}) {
  const epic = controller.readEpic(bindEpic({ graphDir: owner.graph_dir, phase: owner.phase }));
  const entry = epic?.checkpoint.recovery.admission?.attempts[id];
  const { local, claim } = controller.readEffect(owner, id);
  const shared = createRepositoryEffectStore().read();
  const marker = shared.protections[epicKey(owner)];
  const parent = entry?.parent && epic.checkpoint.recovery.admission.attempts[entry.parent];
  const parentClaim = entry?.parent && shared.intents[intentKey(owner, entry.parent)];
  const native = entry?.native_dispatch;
  const repaired = epic?.checkpoint.recovery.base_repairs?.[id]?.base_oid;
  const completedReview = architecture && entry?.kind === 'duty' && entry.status === 'settled' && claim?.status === 'settled'
    && claim.settlement?.disposition === 'applied' && native?.quiescent === true
    && /^[a-f0-9]{64}$/.test(native.receipt_digest || '') && /^[a-f0-9]{64}$/.test(native.result_digest || '')
    && claim.settlement.evidence?.receipt_digest === native.receipt_digest
    && native.dispatch_id === architecture.dispatch_id
    && (!native.architecture_status || native.architecture_status.dispatch_id === architecture.dispatch_id
      && (!architecture.base_tree || native.architecture_status.base_tree === architecture.base_tree));
  requireFact(epic?.owner.epoch === owner.epoch && epic.owner.lease_id === owner.lease_id
    && epic.owner.expires_at > Date.now() && marker?.epoch === owner.epoch && marker.lease_id === owner.lease_id
    && (admission.guardOwnerMode(epic, owner, marker) || historical && marker.mode === epic.mode && !epic.requested_mode)
    && entry?.ticket === ticket && kinds.has(entry.action) && ['registered', 'native', 'settled'].includes(entry.status)
    && local?.fingerprint === entry.fingerprint && claim?.fingerprint === entry.fingerprint && digest(local) === digest(claim)
    && claim.operation.action === entry.action && claim.epoch === entry.epoch
    && claim.resources.some(resource => resource.repository === entry.member?.repository && resource.kind === 'pr'
      && resource.value === subject.pr)
    && (!subject.worktree || claim.resources.some(resource => resource.repository === entry.member?.repository
      && resource.kind === 'worktree' && resource.value === subject.worktree))
    && (architecture ? completedReview && claim.epoch === owner.epoch && claim.lease_id === owner.lease_id
      : historical || claim.epoch === owner.epoch && claim.lease_id === owner.lease_id && claim.status === 'linked'
      && (!entry.parent || parent?.kind === 'guard' && parentClaim?.fingerprint === parent.fingerprint
        && parentClaim.epoch === owner.epoch && parentClaim.lease_id === owner.lease_id && parentClaim.status === 'linked'
        && digest(parentClaim) === digest(epic.checkpoint.intents[intentKey(owner, entry.parent)])))
    && entry.member?.slug?.toLowerCase() === subject.repo.toLowerCase() && entry.member.pr === subject.pr
    && entry.member.head === subject.branch && entry.member.base === subject.base
    && dutyIncludes(entry.worktree, subject.repo, entry.member.base_oid, repaired, subject.baseOid)
    && (!subject.worktree || entry.worktree === subject.worktree && entry.member.common === subject.common),
  'the durable member duty does not authorize this exact target and epoch');
  return { entry, claim, mode: epic.mode };
}

function dutyContext({ cwd, graphDir, repo, pr, ticket, duty, kinds, head, allowPostPush = false, architecture }) {
  const controller = createRunController();
  const live = livePull(cwd, repo, pr);
  const subject = { repo, pr, branch: live.head.ref, base: live.base.ref, baseOid: live.base.sha };
  const lookup = (row) => controller.lookupReviewerTarget({ repo, number: pr, branch: row.head.ref,
    base: row.base.ref, title: row.title, body: row.body });
  const selected = lookup(live);
  const reload = () => {
    const row = livePull(cwd, repo, pr);
    requireFact(row.head.ref === subject.branch && row.head.sha === live.head.sha
      && row.base.ref === subject.base && row.base.sha === subject.baseOid, 'live duty PR head or base changed');
    return row;
  };
  if (selected.status === 'legacy' && !duty && !process.env.SHIPYARD_EPIC_BINDING) {
    return { live, subject, controller, reload, check() {
      requireFact(lookup(reload()).status === 'legacy', 'the legacy PR now requires its epic owner');
    } };
  }
  requireFact(duty && ticket && graphDir && process.env.SHIPYARD_EPIC_BINDING,
    'protected PR mutation requires its current member duty and graph');
  const graph = fs.realpathSync(graphDir);
  requireFact(!selected.protection || graph === selected.protection.identity.graph_dir, 'the duty graph does not own the actual PR');
  const owner = controller.attachEpic(graph, process.env.SHIPYARD_EPIC_BINDING, { publication: true });
  const row = () => currentDuty(controller, owner, duty, ticket, kinds, subject, { historical: allowPostPush, architecture });
  const get = (current = live) => {
    const found = row();
    if (found.mode === 'legacy' || architecture) {
      controller.assertPrEffectOwner(owner, bindRemotePrTarget({ repo, number: pr, ticket, branch: subject.branch,
        canonicalBranch: found.entry.member.canonical_branch, relatedBranches: found.mode === 'legacy' ? [subject.base] : [] }));
    } else {
      requireFact(lookup(current).status === 'protected', 'the duty has no protected PR target');
    }
    return found;
  };
  const check = () => {
    const row = get(reload());
    requireFact(head === undefined || head === live.head.sha, 'the journal head differs from the live duty head');
    if (!allowPostPush) {
      requireFact(row.entry.member.head_oid === live.head.sha, 'the member duty head moved');
      if (row.entry.status === 'registered') admission.verifyDuty({ graphDir: graph, ticket, duty, action: row.entry.action });
    }
    return row;
  };
  check();
  return { live, subject, controller, owner, check, get };
}

function verifyFallback(graph, owner, controller, details, ticketRow, cwd) {
  const { readPublished, matchesPublicationHead } = require('./wait-events.cjs');
  const { createGraphRunStore } = require('./run-store.cjs');
  const store = createGraphRunStore(graph);
  const before = store.read().publication_head;
  const published = readPublished({ graphDir: graph });
  const row = published.state?.[details.ticket];
  requireFact(published.ok && matchesPublicationHead(graph, before) && digest(before) === digest(store.read().publication_head)
    && row?.base === details.base && row.base_oid === details.base_oid, 'the committed fallback base or publication moved');
  if (details.handoff_digest) {
    const handoff = controller.readMergeHandoff(owner, ticketRow.primary_parent, undefined, { publication: true });
    requireFact(handoff && digest(handoff) === details.handoff_digest && handoff.target === details.base,
      'the publication repair parent handoff changed');
    const { livePullRequest } = require('./deliver-dispatch.cjs');
    const parent = livePullRequest((_file, args) => ghProbe(cwd, args), details.repo, handoff.parent.number);
    requireFact(parent.state === 'closed' && parent.merged === true && parent.merge_commit_sha === handoff.landingOid
      && parent.head.ref === handoff.parent.branch && parent.head.sha === handoff.parent.headOid
      && parent.head.repo?.full_name?.toLowerCase() === details.repo.toLowerCase() && parent.base.ref === details.base,
    'the parent landing no longer proves the epic fallback');
  }
}

function verifyNoPr(graphDir, repo, details) {
  const board = readBoard(graphDir)[details.ticket];
  const ledger = require('./pr-ledger.cjs').readLedger(graphDir).entries[details.ticket];
  requireFact(!ledger && !board?.pr && !board?.pr_binding && !details.known_pr
    && !ticketPulls(repo.root, details.repo, details.ticket, [details.branch], [], details.marker).length,
  'the pre-PR repair has no authoritative PR absence');
}

// @invariant: A claim settled as not applied never blocks its repair; the next intent id derives from it.
function repairIntent(controller, session, first, reserving) {
  let id = first;
  let newest = first;
  for (;;) {
    const { claim } = controller.readEffect(session, id);
    if (!claim) return reserving ? id : newest;
    if (claim.status !== 'settled' || claim.settlement?.disposition !== 'not_applied') return id;
    newest = id;
    id = 'base-repair-' + digest([id]);
  }
}

const neverDispatched = entry => entry?.kind === 'duty' && entry.status === 'registered'
  && REPAIR_DUTIES.has(entry.action)
  && !entry.native_dispatch && !entry.runtime && !entry.dispatched && !entry.detached_pid;

// @security: Only a base repair claim or a never-dispatched repair duty has a settlement subject.
function repairSubject(graphDir, id, env) {
  const graph = fs.realpathSync(graphDir);
  const claim = Object.values(createRepositoryEffectStore().read().intents)
    .find(entry => entry.intent_id === id && entry.identity.graph_dir === graph);
  if (!claim || claim.status === 'settled') return null;
  const controller = createRunController();
  const scope = bindEpic({ graphDir: graph, phase: claim.identity.phase });
  const record = claim.epoch === null ? null : controller.readEpic(scope);
  let facts;
  if (claim.operation.action === 'base-repair') {
    const { ticket, repo: slug, worktree, branch, pr, base } = claim.operation.details;
    facts = { ticket, slug, worktree, root: worktree, branch, pr, base,
      head: claim.operation.head, pinned: claim.operation.base };
  } else {
    const entry = record?.checkpoint.recovery.admission?.attempts[id];
    if (!neverDispatched(entry) || claim.fingerprint !== entry.fingerprint) return null;
    const { member } = entry;
    facts = { duty: true, ticket: entry.ticket, slug: member.slug, worktree: entry.worktree,
      root: entry.worktree || member.checkout, branch: member.head, pr: member.pr, base: member.base,
      head: member.head_oid, pinned: member.base_oid };
  }
  const git = gitEnvironment(env);
  const repo = admission.repositoryAndRoot(facts.root, git);
  requireFact(claim.resources.some(item => item.repository === repo.repository && item.kind === 'pr'
    && item.value === facts.pr), 'the repair checkout origin changed');
  const owner = claim.epoch === null ? null
    : controller.attachEpic(graph, env.SHIPYARD_EPIC_BINDING, { publication: true });
  requireFact(!owner || owner.phase === claim.identity.phase, 'the repair claim belongs to another epic');
  let receipt = record?.checkpoint.recovery.base_repairs?.[id] || null;
  if (!record) {
    const file = path.resolve(facts.root,
      gitProbe(facts.root, ['rev-parse', '--git-path', `shipyard-${id}.json`], git).trim());
    if (fs.existsSync(file)) receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  const current = !owner || claim.epoch === owner.epoch || receipt?.adopted_epoch === owner.epoch;
  return { ...facts, id, graph, env, git, repo, scope, claim, receipt, current };
}

// @contract: a refused run may still adopt its claim, so there an earlier epoch alone does not end authority.
function canAuthorize(subject, sameRun = false) {
  if (!subject.current && !sameRun) return false;
  const live = livePull(subject.root, subject.slug, subject.pr);
  if (live.head.sha !== subject.head || live.base.ref !== subject.base) return false;
  const tip = remoteOid(subject.repo, subject.base, subject.git);
  const covers = pinned => includesBase(subject.root, subject.slug, pinned, live.base.sha);
  if (!subject.duty) return tip === subject.pinned && covers(subject.pinned);
  const repaired = subject.receipt?.base_oid;
  if (!repaired) return live.base.sha === subject.pinned;
  return tip === repaired && (live.base.sha === subject.pinned || covers(repaired));
}

function localWork(subject) {
  const read = (...args) => gitProbe(subject.root, args, subject.git).trim();
  const branch = spawnSync('git', gitArgs(subject.root,
    ['rev-parse', '--verify', '--quiet', `refs/heads/${subject.branch}^{commit}`]),
  { env: subject.git, encoding: 'utf8', timeout: 30000 });
  requireFact(!branch.error && (branch.status === 0 || subject.duty && branch.status === 1),
    'the ticket branch is unreadable');
  const tip = branch.status === 0 ? branch.stdout.trim() : null;
  if (!subject.worktree) return { tip, local: tip !== null && tip !== subject.head };
  const at = name => path.resolve(subject.worktree, read('rev-parse', '--git-path', name));
  const merge = fs.existsSync(at('MERGE_HEAD')) ? fs.readFileSync(at('MERGE_HEAD'), 'utf8').trim() : null;
  const operation = UNFINISHED.some(name => !['MERGE_HEAD', 'AUTO_MERGE'].includes(name) && fs.existsSync(at(name)));
  return {
    tip, merge, operation,
    onBranch: read('rev-parse', '--symbolic-full-name', 'HEAD') === `refs/heads/${subject.branch}`,
    dirty: read('status', '--porcelain=v1', '-z', '--untracked-files=no') !== '',
    local: merge !== null || operation || tip !== subject.head,
  };
}

function repairMerge(subject, work) {
  if (!subject.worktree || !work.onBranch || work.operation) return null;
  const tip = remoteOid(subject.repo, subject.base, subject.git);
  const covers = (pinned, reported) => includesBase(subject.root, subject.slug, pinned, reported);
  const fromBase = oid => OID.test(oid || '') && (oid === subject.pinned || oid === subject.receipt?.base_oid
    || Boolean(tip) && covers(oid, subject.pinned) && covers(tip, oid));
  if (work.merge !== null) {
    return work.tip === subject.head && fromBase(work.merge) ? { other: work.merge, commit: null } : null;
  }
  if (work.tip === subject.head || work.dirty) return null;
  const [first, other, extra] = gitProbe(subject.root, ['show', '-s', '--format=%P', work.tip], subject.git)
    .trim().split(' ');
  return first === subject.head && extra === undefined && fromBase(other) ? { other, commit: work.tip } : null;
}

const reportKept = ref => console.error(`base-merge: unpublished repair work is kept at ${ref}`);

function keptRef(subject) {
  const ref = UNPUBLISHED + subject.id;
  const probe = spawnSync('git', gitArgs(subject.root, ['rev-parse', '--verify', '--quiet', ref]),
    { env: subject.git, encoding: 'utf8', timeout: 30000 });
  requireFact(!probe.error && (probe.status === 0 || probe.status === 1), 'the unpublished repair ref is unreadable');
  return probe.status === 0 ? ref : null;
}

// @invariant: The unpublished ref is written and read back before the worktree returns to the reserved head.
async function keepUnpublished(subject, move, run) {
  const read = (...args) => gitProbe(subject.root, args, subject.git).trim();
  const expected = move.commit || subject.head;
  const mutateIn = async (env, ...args) => {
    const result = await run(args, { env, authorize() {
      requireFact(remoteOid(subject.repo, subject.branch, subject.git) === subject.head
        && read('rev-parse', 'HEAD') === expected, 'the repair changed while its unpublished work was kept');
    } });
    requireFact(result.status === 0, `git ${args[0]} could not keep the unpublished repair: ${result.err}`);
    return result.out;
  };
  const mutate = (...args) => mutateIn(subject.git, ...args);
  const gitPath = name => path.resolve(subject.root, read('rev-parse', '--git-path', name));
  let { commit } = move;
  if (!commit) {
    // @invariant: The snapshot uses a private index, so a failed save leaves the conflict stages as they were.
    const source = gitPath('index');
    const index = gitPath(`shipyard-${subject.id}.index`);
    try {
      const { atime, mtimeMs } = fs.statSync(source);
      fs.copyFileSync(source, index);
      // @invariant: A copy dated no later than the original keeps Git comparing racily clean files by content.
      fs.utimesSync(index, atime, Math.floor(mtimeMs / 1000));
      const staging = { ...subject.git, GIT_INDEX_FILE: index };
      await mutateIn(staging, 'add', '-u');
      const tree = await mutateIn(staging, 'write-tree');
      commit = await mutate('commit-tree', tree, '-p', subject.head, '-p', move.other,
        '-m', `shipyard: unpublished repair ${subject.id}`);
    } finally { fs.rmSync(index, { force: true }); }
  }
  const ref = UNPUBLISHED + subject.id;
  await mutate('update-ref', ref, commit);
  requireFact(read('rev-parse', '--verify', ref) === commit, 'the unpublished repair ref was not written');
  reportKept(ref);
  if (!move.commit) await mutate('add', '-u');
  await mutate('reset', move.commit ? '--keep' : '--merge', subject.head);
}

// @invariant: Nothing is settled after a started push, with a moved origin head or on unreadable evidence.
function judgeRepair(subject, { unable = false, sameRun = false } = {}) {
  try {
    if (subject.receipt?.push_started || remoteOid(subject.repo, subject.branch, subject.git) !== subject.head) {
      return { reason: 'the repair may have been published' };
    }
    const authorized = !unable && canAuthorize(subject, sameRun);
    const work = localWork(subject);
    if (authorized && work.local) return { reason: 'the claim can still authorize and holds local work' };
    if (authorized && sameRun && work.dirty) {
      return { reason: 'the claim can still authorize and the tracked tree is dirty' };
    }
    return { settle: true, move: authorized ? null : repairMerge(subject, work), kept: keptRef(subject) };
  } catch (error) {
    return { reason: `the repair evidence cannot be read: ${error.message}` };
  }
}

const repairEvidence = (subject, { move, kept }) => ({ claim: subject.id, ticket: subject.ticket, repo: subject.slug,
  pr: subject.pr, branch: subject.branch, base: subject.base, base_oid: subject.pinned, head: subject.head,
  unpublished: move ? UNPUBLISHED + subject.id : kept });

// @invariant: A duty settlement keeps only a digest, so the epic checkpoint records where its work was moved.
function recordKept(subject, ref) {
  try {
    const controller = createRunController();
    const owner = controller.attachEpic(subject.graph, subject.env.SHIPYARD_EPIC_BINDING, { publication: true });
    controller.updateEpic(owner, checkpoint => {
      checkpoint.recovery.unpublished_repairs = { ...checkpoint.recovery.unpublished_repairs, [subject.id]: ref };
    });
  } catch (error) { console.error(`base-merge: ${ref} was not recorded in the epic: ${error.message}`); }
}

function writeSettlement(subject, evidence) {
  if (subject.duty) {
    admission.reconcileAttempt({ graphDir: subject.graph, duty: subject.id }, { env: subject.env,
      observeReceipt: () => ({ quiescent: true, attempt: subject.id, disposition: 'not_applied',
        receipt_digest: digest(evidence) }) });
    if (evidence.unpublished) recordKept(subject, evidence.unpublished);
    return;
  }
  const settler = createRunController({ observeEffect: () => ({ owner_quiescent: true, disposition: 'not_applied',
    evidence }) });
  const session = subject.claim.epoch === null ? subject.scope
    : settler.attachEpic(subject.graph, subject.env.SHIPYARD_EPIC_BINDING, { publication: true });
  settler.settleEffect(session, subject.id);
}

function outstandingRepair(graphDir, id, env) {
  try {
    const subject = repairSubject(graphDir, id, env);
    return subject ? { subject } : { reason: 'there is no outstanding repair claim to settle' };
  } catch (error) {
    return { reason: `the repair evidence cannot be read: ${error.message}` };
  }
}

async function settleSubject({ subject, reason }, run, { unable, observe, sameRun } = {}) {
  if (!subject) return { settled: false, reason };
  const judged = judgeRepair(subject, { unable, sameRun });
  if (!judged.settle) return { settled: false, reason: judged.reason };
  if (judged.move) await keepUnpublished(subject, judged.move, run);
  const evidence = repairEvidence(subject, judged);
  if (!judged.move && judged.kept) reportKept(judged.kept);
  if (observe) return { settled: false, observation: { owner_quiescent: true, disposition: 'not_applied', evidence } };
  writeSettlement(subject, evidence);
  return { settled: true, unpublished: evidence.unpublished };
}

// @contract: unable treats the claim as expired; observe returns the observation and leaves the claim outstanding.
async function settleUnpublishedRepair({ graphDir, id, env = process.env, unable, observe, sameRun } = {}) {
  const found = outstandingRepair(graphDir, id, env);
  if (!found.subject) return settleSubject(found);
  return gitLifetime(found.subject.repo, id,
    run => settleSubject(outstandingRepair(graphDir, id, env), run, { unable, observe, sameRun }));
}

// @contract: Synchronous and writes nothing to Git; a claim with work to move aside stays outstanding.
function settleIdleRepair({ graphDir, id, env = process.env } = {}) {
  const { subject, reason } = outstandingRepair(graphDir, id, env);
  if (!subject) return { settled: false, reason };
  let holder;
  try { holder = gitGuardStatus(subject.root).lock?.owner; }
  catch (error) { return { settled: false, reason: `the repair evidence cannot be read: ${error.message}` }; }
  if (holder?.operation === id
      && (effectProcessPresent(holder.pid) || holder.group && effectProcessPresent(-holder.group))) {
    return { settled: false, reason: 'the repair is still running' };
  }
  const judged = judgeRepair(subject);
  if (!judged.settle || judged.move) {
    return { settled: false, reason: judged.reason || 'the unpublished repair work must be moved aside first' };
  }
  if (judged.kept) reportKept(judged.kept);
  writeSettlement(subject, repairEvidence(subject, judged));
  return { settled: true };
}

// @contract: A retained duty is returned while it can still authorize, else it settles before a new admission.
async function claimRepairDuty({ graphDir, ticket, action, duty, guard = null, env = process.env }, admit) {
  if (!env.SHIPYARD_EPIC_BINDING) return duty ? { duty } : admit();
  const graph = fs.realpathSync(graphDir);
  const controller = createRunController();
  const owner = controller.attachEpic(graph, env.SHIPYARD_EPIC_BINDING, { publication: true });
  const claimOf = id => controller.readEffect(owner, id).claim;
  if (duty && !(action === 'base-merge' && claimOf(duty)?.settlement?.disposition === 'not_applied')) return { duty };
  const { recovery } = controller.readEpic(bindEpic({ graphDir: graph, phase: owner.phase })).checkpoint;
  const retained = Object.values(recovery.admission?.attempts || {}).find(entry => neverDispatched(entry)
    && entry.ticket === ticket && entry.epoch === owner.epoch && (entry.parent || null) === guard
    && claimOf(entry.attempt)?.status === 'linked');
  if (retained) {
    const id = retained.attempt;
    const runner = recovery.sentinel_actions?.[id];
    requireFact(!runner || !(effectProcessPresent(runner.pid) || runner.group && effectProcessPresent(-runner.group)),
      `the repair under ${id} is still running`);
    const { subject } = outstandingRepair(graph, id, env);
    if (subject && canAuthorize(subject)) return { duty: id, graph_dir: graph, ticket, action: retained.action };
    const outcome = await settleUnpublishedRepair({ graphDir: graph, id, env });
    requireFact(outcome.settled, `the retained repair duty ${id} cannot be settled: ${outcome.reason}`);
  }
  return admit();
}

// @invariant: A settlement failure is reported beside the run and never replaces its outcome.
async function settleBeside(attempt) {
  try { await attempt(); }
  catch (error) { console.error(`base-merge: the repair claim was not settled: ${error.message}`); }
}

// @contract: Reconcile leaves its own linked claim to its result; a reserved, unlinked one never ran.
async function settleEarlier({ graphDir, ticket, pr, worktree }, own) {
  const earlier = Object.values(createRepositoryEffectStore().read().intents).filter(entry => entry.status !== 'settled'
    && entry.operation.action === 'base-repair' && entry.identity.graph_dir === graphDir
    && entry.operation.details.ticket === ticket && entry.operation.details.pr === pr
    && entry.operation.details.worktree === worktree && (entry.intent_id !== own || entry.status === 'reserved'));
  for (const { intent_id: id } of earlier) await settleBeside(() => settleUnpublishedRepair({ graphDir, id }));
}

// @invariant: A killed run's Git lock is retaken under its own settled claim id, and only when abandoned.
async function retireSettledLock(repo, graphDir, pr) {
  const held = gitGuardStatus(repo.root).lock?.owner?.operation;
  const settled = held && Object.values(createRepositoryEffectStore().read().intents).some(entry =>
    entry.intent_id === held && entry.identity.graph_dir === graphDir && entry.status === 'settled'
      && entry.resources.some(item => item.repository === repo.repository && item.kind === 'pr' && item.value === pr));
  if (settled) await gitLifetime(repo, held, async () => {});
}

// @invariant: A settlement failure is reported beside the refusal and never replaces it.
async function settleRefused(pending, refusal) {
  if (!pending || PROBE_REFUSAL.test(refusal.message)) return;
  await settleBeside(async () => {
    const subject = repairSubject(pending.graphDir, pending.id, process.env);
    if (subject?.ticket !== pending.ticket || subject.worktree !== pending.worktree) return;
    await settleUnpublishedRepair({ graphDir: pending.graphDir, id: pending.id, sameRun: true });
  });
}

function cliOptions(argv) {
  const options = {};
  const values = new Set(['worktree', 'base', 'graph', 'duty', 'stage', 'publish-intent', 'parent', ...EXACT_OPTIONS]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      requireFact(!options.ticket, 'only one ticket may be selected');
      options.ticket = arg;
      continue;
    }
    const key = arg.slice(2);
    requireFact(!Object.hasOwn(options, key), `duplicate ${arg}`);
    if (values.has(key)) {
      requireFact(argv[i + 1] && !argv[i + 1].startsWith('--'), `${arg} needs a value`);
      options[key] = argv[++i];
    } else {
      requireFact(['json', 'no-fetch'].includes(key), `unknown option ${arg}`);
      options[key] = true;
    }
  }
  requireFact(options.ticket && options.worktree && options.base,
    'usage: base-merge.cjs <ticket> --worktree <path> --base <ref> [--graph <graph>] [--duty <id>] [--stage <stage>] '
    + '[--expect-pr <number> --expect-head <oid> --expect-base-oid <oid>]');
  options.explicitStage = Object.hasOwn(options, 'stage');
  options.stage ||= 'merge';
  const prePr = PRE_PR_STAGES.includes(options.stage);
  requireFact(prePr === Boolean(options['publish-intent']) && !(options['publish-intent'] && (options.duty || options.parent))
    && (prePr || ['merge', 'publish', 'reconcile'].includes(options.stage)), 'incompatible repair stage or authority selectors');
  if (EXACT_OPTIONS.some(key => Object.hasOwn(options, key))) {
    const pr = Number(options['expect-pr']);
    const head = options['expect-head'];
    const baseOid = options['expect-base-oid'];
    requireFact(options.stage === 'merge' && !options['no-fetch'] && /^[1-9]\d*$/.test(options['expect-pr'] || '')
      && Number.isSafeInteger(pr) && OID.test(head || '') && OID.test(baseOid || ''),
    'exact base refresh requires the PR number, both full object IDs and a fresh fetch at the merge stage');
    options.exact = { pr, head, baseOid };
  }
  return options;
}

async function main(argv, pending = {}) {
  if (argv.length === 1 && argv[0] === '--publish-capabilities') {
    console.log(JSON.stringify({ stages: PRE_PR_STAGES }));
    return;
  }
  const opts = cliOptions(argv);
  const { ticket } = opts;
  let exact = opts.exact;
  const asJson = opts.json;
  const noFetch = opts['no-fetch'];
  const worktree = fs.realpathSync(opts.worktree);
  const base = opts.base;
  function enableRawGit() {
    requireFact(!require('./architecture-target.cjs').GIT_SCOPE_KEYS.some(key => Object.hasOwn(process.env, key)),
      'exact base refresh refuses inherited Git checkout overrides');
    // @invariant: All Git probes and mutations use the recorded objects and ancestry.
    Object.assign(process.env, RAW_GIT);
  }
  if (exact) enableRawGit();
  const env = gitEnvironment();
  process.env.GIT_CONFIG_PARAMETERS = [process.env.GIT_CONFIG_PARAMETERS,
    ...['maintenance.auto=false', 'gc.auto=0'].map(admission.shellQuote)].filter(Boolean).join(' ');
  const fail = (message, code = 2) => { throw Object.assign(new Error(message), { exitCode: code }); };
  const { statusIgnoringScratch } = require('./conveyor-scratch.cjs');
  const { loadTickets, resolveBaseRef, declaredFiles } = require(path.join(__dirname, 'graph-dir.cjs'));
  const { tickets, graphDir } = loadTickets(argv, worktree, 'base-merge');
  const t = tickets[ticket];
  if (!t) fail(`ticket ${ticket} is not in the graph`);
  if (opts.duty && SETTLING_STAGES.includes(opts.stage)) pending.repair = { graphDir, id: opts.duty, ticket, worktree };

  function requireExactCheckout() {
    const fact = args => {
      const result = spawnSync('git', gitArgs(worktree, args), { encoding: 'utf8', env, timeout: 30000 });
      return result.status === 0 ? result.stdout.trim() : null;
    };
    requireFact(fact(['rev-parse', '--show-toplevel']) === worktree
      && fact(['symbolic-ref', '--quiet', 'HEAD']) === `refs/heads/${t.branch}`
      && fact(['rev-parse', '--verify', 'HEAD^{commit}']) === exact.head,
    'the worktree head or fetched base changed since the CI repair observation, or the branch differs from the ticket');
  }
  if (exact) requireExactCheckout();
  let declared;
  try { declared = declaredFiles(t, ticket, graphDir); } catch (e) { fail(e.message); }
  if (!declared.length) fail(`ticket ${ticket} declares no files — Gate 2 should have rejected that graph`);

  // @invariant: Review and repair use the same path ownership matcher.
  const { parse: parseDecl, owns: ownsPath, isGlob, GRAMMAR } = require(path.join(__dirname, 'path-owner.cjs'));

  const unanswerable = declared.filter((d) => parseDecl(d).error);
  if (unanswerable.length) {
    fail(
      `ticket ${ticket} declares ${unanswerable.length} entr${unanswerable.length === 1 ? 'y' : 'ies'} the ownership ` +
      `matcher cannot answer exactly: ${unanswerable.map((d) => `"${d}"`).join(', ')} — Gate 2 should have rejected ` +
      `that graph (run validate-graph.cjs). ${GRAMMAR}. Nothing was merged: which side of a conflict wins is a ` +
      'mutation, and it is not decided from a declaration nobody can resolve.'
    );
  }
  const owns = (p) => declared.some((d) => ownsPath(d, p));

  function contestedBy(p) {
    const out = [];
    for (const [id, row] of Object.entries(tickets)) {
      if (id === ticket) continue;
      if ((row.repo || null) !== (t.repo || null)) continue;
      let theirs;
      try { theirs = declaredFiles(row, id, graphDir); } catch (e) { fail(e.message); }
      for (const d of theirs) {
        if (isGlob(d) && ownsPath(d, p)) out.push(`${id} via "${d}"`);
      }
    }
    return out;
  }

  const git = (args, { tolerate = false } = {}) => {
    const r = spawnSync('git', governed ? gitArgs(worktree, args) : ['-C', worktree, ...args],
      { encoding: 'utf8', env: governed ? env : process.env });
    if (r.status !== 0 && !tolerate) fail(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
    return { status: r.status, out: (r.stdout || '').trim(), raw: r.stdout || '', err: (r.stderr || '').trim() };
  };

  const prePr = PRE_PR_STAGES.includes(opts.stage);
  const binding = process.env.SHIPYARD_EPIC_BINDING;
  const shared = createRepositoryEffectStore().read();
  const graph = fs.realpathSync(graphDir);
  const row = readBoard(graph)[ticket] || {};
  const branchBase = base.replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/, '');
  requireFact((!exact || base === branchBase) && /^[a-zA-Z0-9._/-]+$/.test(branchBase)
    && gitProbe(worktree, ['check-ref-format', `refs/heads/${branchBase}`], env) === '', 'invalid exact base');
  const tracking = `refs/remotes/origin/${branchBase}`;
  const branch = gitProbe(worktree, ['symbolic-ref', '--short', 'HEAD'], env).trim();
  const controller = createRunController();
  let protection;
  try {
    protection = controller.lookupProtectedTarget(bindEffectTarget({ worktree, ticket, branch,
      canonicalBranch: t.branch, managedWorktree: worktree, relatedBranches: [branchBase], ...(exact && { pr: exact.pr }) }));
  } catch (error) {
    if (!noFetch && !binding && !opts.explicitStage && !opts.duty) fail(`fetch failed; refusing cached origin refs before merge: ${error.message}`);
    throw error;
  }
  const common = admission.commonDirectory(worktree, env);
  const protectedCheckout = Object.values(shared.protections).some(marker => marker.identity.repository === common
    || marker.identity.graph_dir === graph);
  const guarded = Boolean(binding || opts.duty || opts.parent || prePr || opts.explicitStage
    || protection.status !== 'legacy' || protectedCheckout);
  let repo;
  try { repo = admission.repositoryAndRoot(worktree, env); }
  catch (error) {
    if (guarded || !noFetch) {
      if (!guarded) fail(`fetch failed; refusing cached origin refs before merge: ${error.message}`);
      throw error;
    }
  }
  const governed = guarded || Boolean(repo);
  let owner, scope, selector, initial, expectedBase, subject, claim, dutyEntry, publishDetails, receipt;
  let publicationPins;
  const oid = ref => {
    const result = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { tolerate: true });
    if (result.status === 1 && !result.err && !result.raw) return null;
    requireFact(result.status === 0 && OID.test(result.out), `unreadable Git revision ${ref}`);
    return result.out;
  };
  const head = () => oid('HEAD');
  function pinnedBase(slug, reported) {
    let tip = null;
    try { tip = remoteOid(repo, branchBase, env); } catch {}
    if (!tip) return reported;
    requireFact(includesBase(repo.root, slug, tip, reported), 'the reported base is not in the history of the remote base tip');
    return tip;
  }
  function requireLiveBaseRefresh() {
    const { normalizeOrigin } = require('./repo-resolve.cjs');
    const { ciRefreshMatchesGraph } = require('./ticket-base.cjs');
    const origin = root => {
      const result = spawnSync('git', gitArgs(root, ['remote', 'get-url', 'origin']),
        { encoding: 'utf8', env, timeout: 30000 });
      return result.status === 0 ? normalizeOrigin(result.stdout.trim()) : null;
    };
    const slug = origin(worktree);
    const board = readBoard(graph);
    const current = board[ticket];
    const canonicalRepo = t.repo || origin(path.resolve(graph, '../..')) || current?.repo;
    const liveTickets = JSON.parse(fs.readFileSync(path.join(graph, 'tickets.json'), 'utf8')).tickets;
    const stackProof = pinned => () => ({
      graphDir: graph,
      authority: { graphDir: graph, ticket, repo: slug,
        ...(owner && { confirmLanding: (id, landing) => {
          const handoff = controller.readMergeHandoff(owner, id, undefined, { publication: true });
          return handoff?.landingOid === landing.merge && handoff.target === landing.into;
        } }) },
      git: {
        resolveRef: ref => ref === tracking ? pinned : null,
        readLanding: number => {
          const pull = JSON.parse(ghProbe(worktree, ['api', `repos/${slug}/pulls/${number}`]));
          if (pull.number !== number || pull.state !== 'closed' || pull.merged !== true
              || pull.head?.repo?.full_name?.toLowerCase() !== slug || pull.base?.repo?.full_name?.toLowerCase() !== slug) return null;
          return { branch: pull.head.ref, into: pull.base.ref, merge: pull.merge_commit_sha, head: pull.head.sha };
        },
        isAncestor: (from, to) => {
          if (!OID.test(from) || !OID.test(to)) return false;
          if (git(['merge-base', '--is-ancestor', from, to], { tolerate: true }).status === 0) return true;
          const comparison = JSON.parse(ghProbe(worktree, ['api', `repos/${slug}/compare/${from}...${to}`]));
          return ['ahead', 'identical'].includes(comparison?.status) && comparison.merge_base_commit?.sha === from;
        },
      },
    });
    requireFact(slug && (!repo.slug || repo.slug.toLowerCase() === slug) && typeof canonicalRepo === 'string'
      && canonicalRepo.toLowerCase() === slug
      && (!current?.repo || current.repo.toLowerCase() === slug) && Number(current?.pr) === exact.pr
      && digest(liveTickets?.[ticket] ?? null) === digest(t)
      && [...new Set([expectedBase, exact.baseOid])]
        .some(pinned => ciRefreshMatchesGraph(ticket, base, liveTickets, board, stackProof(pinned))),
    'exact base refresh cannot verify the ticket PR, graph base and origin repository');
    const result = spawnSync('gh', ['pr', 'view', String(exact.pr), '--repo', 'github.com/' + slug, '--json',
      'number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository'], {
      cwd: worktree, encoding: 'utf8', env, timeout: 30000, maxBuffer: 64 * 1024,
    });
    let live;
    try { if (result.status === 0 && !result.error) live = JSON.parse(result.stdout); } catch {}
    requireFact(live?.number === exact.pr && live.state === 'OPEN' && live.isCrossRepository === false
      && live.headRefName === t.branch && live.headRefOid === exact.head
      && live.baseRefName === base && live.baseRefOid === exact.baseOid,
    'the live PR head or base changed or could not be verified; resync before merging');
  }
  const lookUpRepo = () => {
    const checked = admission.repositoryAndRoot(worktree, env);
    requireFact(digest(checked) === digest(repo) && git(['symbolic-ref', 'HEAD']).out === `refs/heads/${branch}`,
      'the repair checkout, origin, common directory or branch changed');
  };
  const present = name => fs.existsSync(path.resolve(worktree, git(['rev-parse', '--git-path', name]).out));
  const dirty = () => git(['status', '--porcelain=v1', '-z', '--untracked-files=no']).raw;
  const reservedConflict = () => present('MERGE_HEAD')
    && fs.readFileSync(path.resolve(worktree, git(['rev-parse', '--git-path', 'MERGE_HEAD']).out), 'utf8') === expectedBase + '\n';
  let keptAutoMerge = false;
  const clean = () => {
    requireFact(!dirty(), 'tracked repair worktree is dirty');
    for (const name of UNFINISHED) {
      requireFact(keptAutoMerge && name === 'AUTO_MERGE' || !present(name), `unresolved ${name} in the repair worktree`);
    }
  };
  // @invariant: Only an AUTO_MERGE ref with no operation in progress and a clean tracked tree is deleted.
  async function retireStaleAutoMerge(run, authorize, writable = true) {
    // @security: A settled claim or a read-only epic leaves the checkout untouched and tolerates the leftover ref.
    if (!writable || claim?.status === 'settled') { keptAutoMerge = true; return; }
    const stale = () => git(['rev-parse', '--verify', '--quiet', 'AUTO_MERGE'], { tolerate: true }).status === 0
      && !UNFINISHED.some(name => name !== 'AUTO_MERGE' && present(name)) && !dirty();
    if (!stale()) return;
    const args = ['update-ref', '--no-deref', '-d', 'AUTO_MERGE'];
    if (!governed) return git(args);
    const removed = await run(args, { env, authorize() {
      authorize();
      requireFact(stale(), 'the worktree changed before retiring the stale AUTO_MERGE ref');
    } });
    requireFact(removed.status === 0, `the stale AUTO_MERGE ref could not be retired: ${removed.err}`);
  }
  const subjectForPublish = { stage: opts.stage, ticket, worktree, base };
  if (guarded) {
    requireFact(repo && (branch === t.branch || branch === row.pr_binding?.branch) && branch !== branchBase,
      'the repair is outside the actual ticket branch and checkout');
    if (binding) {
      owner = controller.attachEpic(graph, binding, { publication: true });
      scope = bindEpic({ graphDir: graph, phase: owner.phase });
      requireFact(owner.phase === Number(/^\d+/.exec(String(t.phase))?.[0]), 'the repair ticket belongs to another phase');
    }
    requireFact(!Object.values(shared.protections).some(marker => marker.identity.repository === common
      && marker.targets.some(item => item.repository !== repo.repository && (item.kind === 'ticket' && item.value === ticket
        || item.kind === 'ref' && [`refs/heads/${branch}`, `refs/heads/${branchBase}`].includes(item.value)))),
    'the shared checkout origin differs from the protected target');
    if (prePr) {
      requireFact(repo.slug && protection.status === (owner ? 'protected' : 'legacy') && branch === t.branch,
        'publication repair requires the authorized repository and canonical ticket checkout');
      selector = opts['publish-intent'];
      const phase = Number(/^\d+/.exec(String(t.phase))?.[0]);
      scope ??= bindEpic({ graphDir: graph, phase, membership: [ticket] });
      publishDetails = controller.readPublishRepair(owner || scope, selector, subjectForPublish);
      requireFact(publishDetails.initial_ref === `refs/heads/${branch}`
        && publishDetails.graph_dir === graph && publishDetails.phase === phase && publishDetails.repository === repo.repository
        && publishDetails.common === repo.common && publishDetails.repo.toLowerCase() === repo.slug.toLowerCase()
        && publishDetails.fallback === true && t.primary_parent && t.epic === branchBase
        && publishDetails.base_ref === tracking && OID.test(publishDetails.base_oid)
        && OID.test(publishDetails.initial_head), 'publication repair target does not match the reserved checkout and fallback');
      if (owner) {
        const epic = controller.assertTargetOwner(owner, bindEffectTarget({ worktree, ticket, branch,
          managedWorktree: worktree, relatedBranches: [branchBase] }));
        const attempt = epic.checkpoint.recovery.admission?.attempts[publishDetails.attempt];
        requireFact(selector === 'publish-' + publishDetails.attempt && attempt?.kind === 'successor'
          && attempt.ticket === ticket && attempt.worktree === worktree && attempt.checkout?.common === repo.common
          && attempt.repository === repo.repository && attempt.branch === publishDetails.initial_ref
          && attempt.epoch === publishDetails.owner_epoch, 'publication repair target does not match the reserved dispatch');
        const plan = fs.realpathSync(publishDetails.plan_path);
        requireFact(plan === publishDetails.plan_path && typeof (t.plan || t.file) === 'string'
          && path.resolve(graph, '../..', t.plan || t.file) === plan
          && crypto.createHash('sha256').update(fs.readFileSync(plan)).digest('hex') === attempt.plan,
        'publication repair dispatch PLAN moved');
        publicationPins = Object.entries(attempt.base?.inherited || {});
      }
      initial = publishDetails.initial_head;
      expectedBase = publishDetails.base_oid;
    } else {
      const cascade = owner && opts.parent ? controller.readMergeHandoff(owner, opts.parent, ticket, { publication: true }) : null;
      const child = cascade?.children[ticket];
      const slug = repo.slug || child && cascade.repository || row.pr_binding?.repo || t.repo;
      const ledger = require('./pr-ledger.cjs').readLedger(graph).entries[ticket];
      const pr = child?.number || row.pr_binding?.number || row.pr || ledger?.number;
      requireFact(slug && Number.isSafeInteger(pr) && pr > 0 && (!row.pr || row.pr === pr)
        && (!t.repo || t.repo.toLowerCase() === slug.toLowerCase())
        && (!ledger || ledger.number === pr && ledger.head === branch && ledger.repo?.toLowerCase() === slug.toLowerCase()),
      'repair requires one verified open ticket PR');
      const live = livePull(worktree, slug, pr);
      subject = { repo: slug, pr, branch, base: branchBase, baseOid: live.base.sha, worktree, common: repo.common };
      requireFact(!exact || exact.pr === pr && exact.head === live.head.sha && exact.baseOid === subject.baseOid,
        'the CI repair observation differs from the live ticket PR');
      requireFact(live.head.ref === branch && live.base.ref === branchBase && branch !== branchBase
        && ticketPulls(worktree, slug, ticket, [branch, t.branch], [pr]).filter(p => p.state === 'open')
          .map(p => p.number).join(',') === String(pr), 'the exact ticket PR or base is ambiguous');
      expectedBase = pinnedBase(slug, subject.baseOid);
      if (SETTLING_STAGES.includes(opts.stage)) await settleBeside(() => retireSettledLock(repo, graph, pr));
      if (owner && opts.duty) {
        selector = opts.duty;
        dutyEntry = currentDuty(controller, owner, selector, ticket, REPAIR_DUTIES, subject, { historical: true }).entry;
        initial = dutyEntry.member.head_oid;
        requireFact(dutyEntry.member.repository === repo.repository, 'the duty origin changed');
        if (opts.stage === 'merge' && dutyEntry.epoch === owner.epoch && dutyEntry.status === 'registered') {
          // @contract: resuming a recorded conflict, a report the repaired base covers counts as the member base.
          const recorded = controller.readEpic(scope).checkpoint.recovery.base_repairs?.[selector];
          const observePr = (name, number, cwd) => {
            const seen = JSON.parse(ghProbe(cwd, ['pr', 'view', String(number), '--repo', name, '--json',
              'number,state,headRefName,headRefOid,baseRefName,baseRefOid,isCrossRepository']));
            const issued = dutyEntry.member.base_oid;
            return dutyIncludes(cwd, name, issued, recorded.base_oid, seen.baseRefOid) ? { ...seen, baseRefOid: issued } : seen;
          };
          admission.verifyDuty({ graphDir: graph, ticket, duty: selector, action: dutyEntry.action },
            recorded?.conflicts?.length ? { observePr } : {});
        }
      } else {
        requireFact(!opts.duty && (owner && opts.parent || !owner && protection.status === 'legacy'),
          'open-PR repair requires the current member duty');
        if (owner) {
          requireFact(opts.parent === t.primary_parent && cascade?.repository === slug.toLowerCase()
            && child?.status === 'verified' && child.number === pr && child.branch === branch
            && cascade.target === branchBase && child.observedBase === branchBase, 'cascade repair requires the verified parent landing and child retarget');
          initial = child.headOid;
        } else {
          requireFact(row.head_sha && (row.pr_base === branchBase || row.base === branchBase), 'legacy repair has no positively identified ticket head and base');
          initial = row.head_sha;
          scope = bindEpic({ graphDir: graph, phase: Number(/^\d+/.exec(String(t.phase))?.[0]) });
        }
        const first = 'base-repair-'
          + digest([ticket, repo.repository, worktree, pr, branch, initial, branchBase, expectedBase]);
        if (SETTLING_STAGES.includes(opts.stage)) {
          const own = opts.stage === 'reconcile' && repairIntent(controller, owner || scope, first, false);
          await settleEarlier({ graphDir: graph, ticket, pr, worktree }, own);
        }
        selector = repairIntent(controller, owner || scope, first, opts.stage === 'merge');
        const target = bindEffectTarget({ worktree, ticket, branch, canonicalBranch: t.branch, pr,
          managedWorktree: worktree, relatedBranches: [branchBase] });
        if (owner) controller.assertTargetOwner(owner, target);
        const prior = controller.readEffect(owner || scope, selector).claim;
        if (!owner) {
          const actual = controller.lookupReviewerTarget({ repo: slug, number: pr, branch, base: branchBase,
            title: live.title, body: live.body });
          requireFact(actual.status === 'legacy' || actual.status === 'hold' && prior?.status === 'linked'
            && prior.epoch === null && prior.operation.details.pr === pr && prior.operation.details.worktree === worktree,
          'the actual PR requires its current owner');
        }
        if (!prior) {
          requireFact(opts.stage === 'merge' && live.head.sha === initial && head() === initial, 'the repair has no verified merge reservation');
          // @invariant: Nothing is reserved until origin still confirms the pinned base.
          requireFact(remoteOid(repo, branchBase, env) === expectedBase, 'the remote base moved before repair');
          const result = controller.reserveEffect(owner || scope, { intentId: selector, target, action: 'base-repair',
            head: initial, base: expectedBase, details: { ticket, repo: slug, common: repo.common, worktree, branch, pr, base: branchBase, parent: opts.parent || null } });
          requireFact(result.created, 'the repair was reserved by another invocation');
          if (owner) requireFact(controller.linkEffect(owner, selector).granted, 'the scoped repair reservation was fenced');
        } else if (owner && prior.status === 'reserved') {
          requireFact(false, 'the prior cascade repair reservation requires reconciliation');
        }
        if (SETTLING_STAGES.includes(opts.stage)) pending.repair = { graphDir: graph, id: selector, ticket, worktree };
      }
      requireFact(!exact || exact.head === initial,
        'the CI repair observation differs from the reserved ticket PR');
    }
    claim = controller.readEffect(owner || scope, selector).claim;
    requireFact(claim && (claim.status === 'linked' || !prePr && opts.stage !== 'merge' && claim.status === 'settled'),
      'the repair claim is not linked');
  }

  if (!governed) {
    requireFact(branch === t.branch && branch !== branchBase, 'local repair is outside the ticket branch');
  }

  const receiptFile = guarded && !owner
    ? path.resolve(worktree, git(['rev-parse', '--git-path', `shipyard-${selector}.json`]).out) : null;
  const fingerprint = guarded && digest([claim.fingerprint, initial, expectedBase, worktree, branch,
    subject ? { ...subject, baseOid: expectedBase } : null]);
  function readReceipt() {
    if (owner) return controller.readEpic(scope).checkpoint.recovery.base_repairs?.[selector] || null;
    if (!receiptFile || !fs.existsSync(receiptFile)) return null;
    return JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  }
  function saveReceipt(update) {
    const next = { ...receipt, fingerprint, ...update, base_oid: expectedBase, ...(exact && { exact }) };
    if (owner) {
      if (opts.stage === 'reconcile' && controller.readEpic(scope).restart?.stage === 'reconciling') {
        controller.recordRestartRepair(owner, selector, claim.fingerprint, digest(receipt || null), next);
      } else {
        controller.updateEpic(owner, checkpoint => {
          checkpoint.recovery.base_repairs ??= {};
          requireFact(digest(checkpoint.recovery.base_repairs[selector] || null) === digest(receipt || null),
            'repair progress changed in the durable checkpoint');
          checkpoint.recovery.base_repairs[selector] = next;
        });
      }
    } else if (receiptFile) writeAtomic(receiptFile, JSON.stringify(next));
    receipt = next;
  }
  function observeOpen() {
    const live = livePull(worktree, subject.repo, subject.pr);
    requireFact(live.head.ref === branch && live.base.ref === branchBase
      && includesBase(worktree, subject.repo, expectedBase, live.base.sha), 'the live PR repository, branch or base changed');
    return live.head.sha;
  }
  function authority({ mutation = false, remoteHead = initial } = {}) {
    lookUpRepo();
    if (!guarded) {
      const target = bindEffectTarget({ worktree, ticket, branch, canonicalBranch: t.branch, managedWorktree: worktree,
        relatedBranches: [branchBase], ...(exact && { pr: exact.pr }) });
      requireFact(controller.lookupProtectedTarget(target, { includeOutstanding: true }).status === 'legacy',
        'the Git target is now protected');
      refAuthority(repo, branchBase);
      return;
    }
    const current = controller.readEffect(owner || scope, selector).claim;
    requireFact(current?.fingerprint === claim.fingerprint && (current.status === 'linked' || !mutation && current.status === 'settled'),
      'the repair reservation changed');
    if (owner) {
      const target = bindEffectTarget({ worktree, ticket, branch, canonicalBranch: t.branch,
        managedWorktree: worktree, relatedBranches: [branchBase], ...(subject ? { pr: subject.pr } : {}) });
      const epic = controller.assertTargetOwner(owner, target);
      if (mutation && epic.mode === 'legacy' && !prePr) {
        controller.assertPrEffectOwner(owner, target);
        requireFact(gitGuardStatus(worktree).mode === 'active', 'legacy repair requires the upgraded Git lifetime guard');
      } else {
        requireFact(!mutation || epic.mode === 'active', 'draining repair can only reconcile observations');
      }
      requireFact(!mutation || !claim.lease_id || current.lease_id === claim.lease_id,
        'the repair reservation lease changed');
      requireFact(!mutation || current.epoch === owner.epoch || receipt?.adopted_epoch === owner.epoch || prePr,
        'the repair requires reconciliation in the current owner epoch');
    } else if (!prePr) {
      requireFact(!Object.values(createRepositoryEffectStore().read().protections).some(marker =>
        marker.targets.some(item => current.resources.some(target => resourceKey(item) === resourceKey(target)))),
      'the legacy repair target became protected');
    }
    refAuthority(repo, branchBase, owner, intentKey(current.identity, selector));
    requireFact(remoteOid(repo, branchBase, env) === expectedBase, 'the remote base moved before repair');
    if (prePr) {
      controller.readPublishRepair(owner || scope, selector, subjectForPublish);
      if (owner) verifyFallback(graph, owner, controller, publishDetails, t, worktree);
      else {
        const live = readBoard(graph)[ticket];
        const row = loadTickets(argv, worktree, 'base-merge').tickets[ticket];
        requireFact(digest(row || null) === publishDetails.graph_digest
          && live?.base === base && (live.base_oid == null || live.base_oid === expectedBase),
          'the legacy publication fallback base moved');
      }
      verifyNoPr(graph, repo, publishDetails);
    } else {
      if (dutyEntry) {
        currentDuty(controller, owner, selector, ticket, REPAIR_DUTIES, subject,
          { historical: !mutation || current.epoch !== owner.epoch });
      } else if (owner && opts.parent) {
        const handoff = controller.readMergeHandoff(owner, opts.parent, ticket, { publication: true });
        const child = handoff?.children[ticket];
        requireFact(child?.status === 'verified' && child.headOid === initial && child.branch === branch
          && child.number === subject.pr && child.observedBase === branchBase,
        'the cascade handoff no longer proves the reserved child');
        const { livePullRequest } = require('./deliver-dispatch.cjs');
        const parent = livePullRequest((_file, args) => ghProbe(worktree, args), subject.repo, handoff.parent.number);
        requireFact(parent.state === 'closed' && parent.merged === true && parent.merge_commit_sha === handoff.landingOid
          && parent.head.sha === handoff.parent.headOid && parent.head.ref === handoff.parent.branch
          && parent.head.repo?.full_name?.toLowerCase() === subject.repo.toLowerCase() && parent.base.ref === branchBase,
        'the live parent landing differs from the verified handoff');
      }
      const observed = observeOpen();
      requireFact(observed === remoteHead && remoteOid(repo, branch, env) === observed,
        'the exact live PR and origin head differ from the repair pin');
    }
  }

  let verified = null;
  const treeOf = commit => git(['show', '-s', '--format=%T', commit]).out;
  const originHead = () => {
    try { return remoteOid(repo, branch, env); } catch { return null; }
  };

  function publishedHead(before) {
    if (prePr) return false;
    if (guarded) return before === initial;
    const recorded = row.pr || row.pr_binding?.number || require('./pr-ledger.cjs').readLedger(graph).entries[ticket]?.number;
    return Boolean(recorded) && remoteOid(repo, branch, env) === before;
  }

  // @security: a fact that cannot be read means "needs verification"; no caller input switches this off.
  function needsVerification(before, result, pinned) {
    if (result === before || owner) return false;
    try {
      const automatic = git(['merge-tree', '--write-tree', before, pinned], { tolerate: true });
      return !(publishedHead(before) && !receipt?.conflicts?.length && automatic.status === 0
        && automatic.out === treeOf(result));
    } catch { return true; }
  }

  // @contract: returns the evidence fields of a result, or the verification still to run outside the Git lock.
  function verificationDue(before, result, pinned) {
    if (verified?.head === result) return { fields: verified.fields };
    if (!needsVerification(before, result, pinned)) return { fields: {} };
    const plan = verificationPlan(graph, t);
    if (!plan) return { fields: {} };
    const tree = treeOf(result);
    const evidence = receipt?.verification_evidence;
    if (receipt?.merged_tree === tree
        && passingEvidence(verificationStateRoot(), evidence, { ticket, planSha256: plan.planSha256, tree })) {
      return { fields: { verification_evidence: evidence, merged_tree: tree } };
    }
    return { run: { head: result, tree, plan } };
  }

  function rereadClaim() {
    const current = controller.readEffect(owner || scope, selector).claim;
    requireFact(current?.fingerprint === claim.fingerprint, 'the repair reservation changed during verification');
    claim = current;
  }

  // @security: the stage checks run again under the lock before a verified merge is recorded or reported.
  function confirmVerified(expected, pinned, published) {
    requireFact(head() === expected, 'the head moved during verification; nothing was recorded or pushed');
    if (guarded) {
      receipt = readReceipt();
      requireFact(receipt && receipt.fingerprint === fingerprint, 'the existing repair belongs to a different target');
      rereadClaim();
      authority({ mutation: true });
      proveResult(expected);
      return;
    }
    if (governed) {
      authority();
      requireFact(oid(tracking) === pinned && remoteOid(repo, branchBase, env) === pinned,
        'the base moved during verification; nothing was recorded or pushed');
      requireFact(originHead() === published, 'the remote ticket branch moved during verification');
    } else {
      requireFact(oid(resolveBaseRef(worktree, base)) === pinned, 'the base moved during verification');
    }
    clean();
  }

  function ancestor(from, to) {
    const result = git(['merge-base', '--is-ancestor', from, to], { tolerate: true });
    requireFact(result.status === 0 || result.status === 1, 'Git ancestry is unreadable');
    return result.status === 0;
  }

  function conflictEvidence(excluded, commit) {
    const raw = commit ? git(['ls-tree', '-r', '-z', commit]).raw : git(['ls-files', '--stage', '-z']).raw;
    const rows = raw.split('\0').filter(Boolean).map(line => {
      const tab = line.indexOf('\t');
      requireFact(tab > 0, 'unreadable conflict index or tree entry');
      const name = line.slice(tab + 1);
      const [mode, kind, value] = line.slice(0, tab).split(' ');
      if (excluded.includes(name)) return null;
      requireFact(commit || value === '0', 'unresolved index path outside the ticket conflict');
      const object = commit ? value : kind;
      requireFact(OID.test(object), 'conflict evidence has no exact blob or gitlink');
      return [name, mode, object];
    }).filter(Boolean);
    return digest(rows.sort((a, b) => a[0].localeCompare(b[0])));
  }

  // @invariant: A refused resolution is not staged, so the conflict keeps its index stages.
  function requireResolved(owned) {
    const check = git(['diff', '--no-color', '--check', 'HEAD', '--', ...owned], { tolerate: true });
    requireFact(check.status === 0 || check.status === 2, `the conflict resolution cannot be checked: ${check.err}`);
    const marked = [...new Set(check.out.split('\n').map(line => /^(.*):\d+: leftover conflict marker$/.exec(line)?.[1])
      .filter(Boolean))];
    requireFact(!marked.length, `conflict markers remain, so nothing was staged: ${marked.join(', ')}`);
    const unmerged = git(['diff', '--name-only', '-z', '--diff-filter=U']).raw.split('\0').filter(Boolean);
    if (!unmerged.length) return;
    // @security: A conflict without markers that still reads as the merge left it was resolved by nobody.
    const edited = git(['diff', '--no-renames', '--name-only', '-z', 'AUTO_MERGE', '--', ...unmerged], { tolerate: true });
    const untouched = unmerged.filter(name => edited.status !== 0 || !edited.raw.split('\0').includes(name));
    requireFact(!untouched.length, `conflicts are still unresolved, so nothing was staged: ${untouched.join(', ')}; `
      + 'edit the file, or settle it with `git add` or `git rm`');
  }

  function proveResult(result) {
    clean();
    requireFact(result && oid(tracking) === expectedBase && ancestor(initial, result) && ancestor(expectedBase, result),
      'repair result does not contain its exact initial head and pinned base');
    if (result === initial) return;
    const parents = git(['show', '-s', '--format=%P', result]).out;
    requireFact(result === expectedBase || parents === `${initial} ${expectedBase}`, 'repair topology differs from the reserved Git operation');
    const last = git(['reflog', '-1', '--format=%H %gs', `refs/heads/${branch}`]).out;
    const resolved = receipt?.conflicts?.length && receipt.conflicts.every(owns) && receipt.conflict_index
      && receipt.conflict_index === conflictEvidence(receipt.conflicts, result)
      && last.startsWith(`${result} commit (merge):`);
    requireFact(receipt?.result === result && receipt.tree === git(['show', '-s', '--format=%T', result]).out
      || receipt?.merge_started === true && last.startsWith(`${result} shipyard-repair-${selector}:`) || resolved,
    'completed worktree head has no attributable repair evidence');
    const measured = publicationPins?.length ? scopeBase({ root: worktree, base: expectedBase,
      row: t, tickets, env, cascade: publicationPins }) : null;
    const from = measured?.kind === 'tree' ? measured.tree : expectedBase;
    const delta = git(['diff', '--no-renames', '--name-only', '-z', from, result]).raw;
    requireFact(delta.split('\0').filter(Boolean).every(owns), 'the repair result changes paths outside the ticket');
  }

  function settleRepair(result, fields) {
    const settler = createRunController({ observeEffect: () => ({ owner_quiescent: true, disposition: 'applied',
      evidence: { ticket, repo: subject.repo, pr: subject.pr, branch, base: branchBase, base_oid: expectedBase,
        head: result, ...fields } }) });
    const session = owner ? settler.attachEpic(graph, binding, { publication: true }) : scope;
    settler.settleEffect(session, selector);
  }

  function writableRepair() {
    if (!owner) return true;
    const epic = controller.readEpic(scope);
    return epic.mode === 'active' && (!epic.restart || epic.restart.stage === 'complete')
      || epic.mode === 'legacy' && epic.restart?.stage === 'complete';
  }

  async function protectedRepair(run) {
    receipt = readReceipt();
    requireFact(!receipt || receipt.fingerprint === fingerprint, 'the existing repair belongs to a different target');
    if (receipt?.exact) {
      const bound = receipt.exact;
      requireFact(subject && bound.pr === subject.pr && bound.head === initial
        && includesBase(worktree, subject.repo, expectedBase, bound.baseOid)
        && (!exact || digest(exact) === digest(bound)), 'the recorded exact refresh differs from its repair reservation');
      exact = bound;
      enableRawGit();
      Object.assign(env, RAW_GIT);
    }
    if (verified) {
      requireFact(head() === verified.head, 'the head moved during verification; nothing was recorded or pushed');
      rereadClaim();
    }
    if (!guarded) {
      authority();
      initial = exact?.head || head();
      expectedBase = exact ? pinnedBase(repo.slug, exact.baseOid) : remoteOid(repo, branchBase, env);
      requireFact(expectedBase && branch === t.branch && branch !== branchBase, 'legacy repair has no exact branch and base');
      return mergeWork(run);
    }
    if (opts.stage === 'pre-pr-reconcile') {
      authority();
      await retireStaleAutoMerge(run, () => authority(), writableRepair());
      clean();
      const actual = head();
      if (actual === initial && !ancestor(expectedBase, actual)) {
        controller.recordPublishRepair(owner || scope, selector, subjectForPublish, { disposition: 'not_applied', head: initial, base: expectedBase });
        return;
      }
      proveResult(actual);
      const due = verificationDue(initial, actual, expectedBase);
      if (due.run) return { run: due.run };
      if (due.fields.verification_evidence) saveReceipt(due.fields);
      controller.recordPublishRepair(owner || scope, selector, subjectForPublish,
        { disposition: 'applied', head: actual, base: expectedBase, ...due.fields });
      return;
    }
    if (opts.stage === 'reconcile' || opts.stage === 'publish') {
      requireFact(!prePr && (receipt || opts.stage === 'reconcile' && owner && opts.parent),
        'publish requires a durable repair result');
      const actual = head();
      const liveHead = observeOpen();
      requireFact(liveHead === initial || receipt?.push_started && liveHead === receipt.result,
        'the live head is outside the reserved repair');
      authority({ remoteHead: liveHead });
      const writable = writableRepair();
      await retireStaleAutoMerge(run, () => authority({ remoteHead: liveHead }), writable);
      const released = claim.settlement?.disposition === 'not_applied';
      if (opts.stage === 'reconcile' && !owner && !released && actual === initial && receipt.conflicts?.length && reservedConflict()) {
        console.log(JSON.stringify({ ticket, stage: opts.stage, head: actual, disposition: 'resolution_pending', effect: selector }));
        return;
      }
      if (opts.stage === 'reconcile' && actual === initial && (released
          || !receipt?.result && (!receipt || oid(tracking) !== expectedBase || !ancestor(expectedBase, initial)))) {
        clean();
        if (!released) saveReceipt({ merge_started: false, adopted_epoch: writable ? owner?.epoch ?? null : null });
        if (!released && !dutyEntry) {
          await settleBeside(() => settleSubject(outstandingRepair(graph, selector, process.env), run));
        }
        console.log(JSON.stringify({ ticket, stage: opts.stage, head: actual, disposition: 'not_applied', effect: selector }));
        return;
      }
      proveResult(actual);
      if (opts.stage === 'publish') requireFact(receipt.result === actual, 'publish requires a verified recorded clean repair result');
      const pushed = liveHead === actual;
      let fields = {};
      if (!(pushed && claim.settlement?.disposition === 'applied')) {
        let due = { fields };
        try { due = verificationDue(initial, actual, expectedBase); }
        catch (error) {
          if (!pushed) throw error;
          console.error(`base-merge: ${error.message}`);
        }
        // @contract: origin already holds a pushed result, so a failed run only leaves it without evidence.
        if (due.run) return { run: due.run, optional: pushed };
        fields = due.fields;
      }
      if (opts.stage === 'reconcile') {
        saveReceipt({ result: actual, tree: treeOf(actual),
          adopted_epoch: writable ? owner?.epoch ?? null : null, ...(pushed ? { pushed: true } : {}), ...fields });
        if (pushed) settleRepair(actual, fields);
      } else {
        if (fields.verification_evidence) saveReceipt(fields);
        if (!pushed) {
          requireFact(await runRepairGates(actual), 'repair publication gates failed');
          authority({ mutation: true });
          saveReceipt({ push_started: true });
          const url = gitProbe(worktree, ['remote', 'get-url', '--push', 'origin'], env).trim();
          const push = await run(['push', '--no-follow-tags', '--recurse-submodules=no', ...(!repo.slug ? [LOCAL_RECEIVE] : []),
            '--', url, `${actual}:refs/heads/${branch}`], {
            env, authorize() {
              authority({ mutation: true });
              requireFact(head() === actual && oid(tracking) === expectedBase, 'local repair pins changed before push');
              clean();
            },
          });
          requireFact(push.status === 0, `repair push has an uncertain result: ${push.err}`);
          authority({ remoteHead: actual });
        }
        if (!receipt.pushed) saveReceipt({ pushed: true });
        settleRepair(actual, fields);
      }
      console.log(JSON.stringify({ ticket, stage: opts.stage, head: actual, previous_head: initial, pushed: receipt.pushed === true, effect: selector,
        pr: subject.pr, base: branchBase, repo: subject.repo }));
      return;
    }
    authority({ mutation: true });
    if (receipt?.conflicts?.length && head() === initial) return mergeWork(run, true);
    requireFact((!receipt?.merge_started || prePr && publishDetails.repair.progress == null) && head() === initial,
      'an earlier repair must be reconciled before merging again');
    return mergeWork(run);
  }

  function requiresSignature() {
    const value = git(['config', '--bool', '--get', 'commit.gpgsign'], { tolerate: true });
    requireFact(value.status === 0 || value.status === 1 && !value.err, 'Git signing policy is unreadable');
    return value.out === 'true';
  }

  async function runRepairGates(actual) {
    const scripts = [
      ['scope-gate', ticket, '--worktree', worktree, '--base', expectedBase, '--graph', graph],
      ['comment-policy', 'check', ticket, '--worktree', worktree, '--base', expectedBase, '--head', actual,
        '--project-root', path.resolve(graph, '../..'), '--json'],
    ];
    for (const [file, ...args] of scripts) {
      const gate = spawnSync(process.execPath, [path.join(__dirname, file + '.cjs'), ...args],
        { cwd: worktree, env, encoding: 'utf8', timeout: 60000 });
      requireFact(gate.status === 0, gate.stderr?.trim() || gate.stdout?.trim() || `${file} refused the repair head`);
    }
    if (requiresSignature()) {
      const signer = require('./commit-signer.cjs');
      const observed = signer.verifyCommitSignature(worktree, actual, { env });
      requireFact(['G', 'U'].includes(observed.code) && observed.signer === signer.signerFingerprint(worktree, { env }),
        'the repair result lacks the configured host signature');
    }
    return true;
  }

  async function mergeWork(run, resolvePending = false) {
    const mutate = async (args, stage, tolerate = false) => {
      if (!governed) return git(args, { tolerate });
      const authorize = () => {
        authority({ mutation: true });
        requireFact(!(guarded || exact) || head() === initial, 'ticket head moved before completing the reserved repair');
        if (stage !== 'fetch' && stage !== 'tracking' && (!exact || guarded || stage === 'merge')) {
          requireFact(oid(tracking) === expectedBase, 'the tracking OID moved');
        }
      };
      authorize();
      if (exact && (stage === 'fetch' || stage === 'tracking' || stage === 'merge')) {
        requireLiveBaseRefresh();
        requireExactCheckout();
      }
      if (guarded) {
        if (prePr) controller.recordPublishRepairProgress(owner || scope, selector, subjectForPublish,
          { mutation_started: true, ...(stage === 'fetch' ? {} : { head: initial }) });
        saveReceipt({ substage: stage, ...(stage === 'merge' ? { merge_started: true } : {}) });
      }
      const result = await run(args, { fetch: stage === 'fetch', authorize, env: guarded
        ? { ...env, GIT_REFLOG_ACTION: `shipyard-repair-${selector}:${stage}` } : env });
      if (!tolerate && result.status !== 0) fail(`git ${args[0]} failed: ${result.err}`);
      return result;
    };
    function requireAbsent(ref) {
      const probe = git(['rev-parse', '--verify', '--quiet', ref], { tolerate: true });
      if (probe.status !== 1 || probe.raw || probe.err) fail(`cannot establish absent ${ref}; refusing merge`);
    }
    async function fetchExactBase() {
      requireAbsent('MERGE_HEAD');
      requireAbsent('AUTO_MERGE');
      const previous = git(['rev-parse', '--verify', '--quiet', tracking], { tolerate: true });
      const old = previous.status === 0 && OID.test(previous.out) ? previous.out
        : previous.status === 1 && !previous.raw && !previous.err ? '0'.repeat(expectedBase.length) : null;
      requireFact(old, 'cannot establish the exact tracking ref before fetch');
      // @invariant: A fetch can write only this private ref until the branch and live PR agree.
      const staged = `refs/shipyard/ci-base-refresh/${crypto.randomUUID()}`;
      try {
        const fetched = await mutate(isolatedFetch(repo, `refs/heads/${branchBase}`, staged, env), 'fetch', true);
        requireFact(fetched.status === 0, `fetch failed; refusing cached origin refs before merge: ${fetched.err || fetched.out}`);
        requireFact(oid(staged) === expectedBase, 'the fetched base changed since the CI repair observation');
        const updated = await mutate(['update-ref', '--no-deref', tracking, expectedBase, old], 'tracking', true);
        requireFact(updated.status === 0, 'the shared tracking ref moved during the exact base fetch');
      } finally {
        const retired = await run(['update-ref', '--no-deref', '-d', staged], { env, authorize() {
          requireFact(digest(admission.repositoryAndRoot(worktree, env)) === digest(repo),
            'the repository changed before retiring the private base fetch ref');
        } });
        requireFact(retired.status === 0, 'the private base fetch ref could not be retired');
      }
    }
    const finishMerge = (before, pinned, report) => {
      const record = fields => {
        if (!guarded) return report({});
        const actual = head();
        saveReceipt({ result: actual, tree: treeOf(actual), ...fields });
        if (prePr) controller.recordPublishRepair(owner || scope, selector, subjectForPublish,
          { disposition: 'applied', head: actual, base: expectedBase, ...fields });
        return report({ head: actual, effect: selector });
      };
      if (guarded) {
        authority();
        proveResult(head());
      }
      const due = verificationDue(before, head(), pinned);
      if (!due.run) return record(due.fields);
      const published = guarded ? null : originHead();
      return { run: due.run, confirm() {
        confirmVerified(due.run.head, pinned, published);
        record(verified.fields);
      } };
    };
    if (resolvePending) {
      requireFact(oid(tracking) === expectedBase && reservedConflict(), 'worktree does not hold the reserved conflict');
      const owned = receipt.conflicts;
      requireFact(receipt.conflict_index === conflictEvidence(owned), 'the reserved non-conflict index changed');
      const changed = git(['diff', '--name-only', '-z']).raw.split('\0').filter(Boolean);
      requireFact(owned.every(owns) && changed.every(name => owned.includes(name)),
        'the conflict resolution edits paths outside the authorized conflict');
      const staged = git(['diff', '--cached', '--name-only', '-z']).raw.split('\0').filter(Boolean);
      const scope = git(['diff', '--name-only', '-z', initial, expectedBase]).raw.split('\0').filter(Boolean);
      requireFact(staged.every(name => owned.includes(name) || scope.includes(name)), 'conflict resolution staging escaped its scope');
      requireResolved(owned);
      const addable = owned.filter(name => fs.existsSync(path.join(worktree, name)) || git(['ls-files', '--', name]).raw);
      if (addable.length) await mutate(['add', '--', ...addable], 'resolve');
      git(['diff', '--cached', '--check']);
      requireFact(!git(['diff', '--name-only', '-z', '--diff-filter=U']).raw && !git(['diff', '--name-only', '-z']).raw,
        'conflict resolution is incomplete');
      await mutate(['commit', '--no-edit'], 'commit');
      return finishMerge(initial, expectedBase, result => {
        console.log(JSON.stringify({ ticket, result: 'resolved scoped conflicts', ...result }));
      });
    }
    // @invariant: A failed status probe cannot establish tracked cleanliness.
    let dirtyCheck;
    try {
      dirtyCheck = statusIgnoringScratch(worktree, { untracked: 'no' });
    } catch (error) {
      fail(`git status failed — cannot confirm the worktree is clean: ${String(error.stderr || error.message).trim() || 'unknown error'}`);
    }
    if (!dirtyCheck.ok) fail(`git status failed — cannot confirm the worktree is clean: ${dirtyCheck.code}`);
    if (dirtyCheck.entries.length) {
      fail('the worktree has uncommitted changes to tracked files — commit or stash before merging the base in');
    }
    await retireStaleAutoMerge(run, () => authority({ mutation: true }));

    let baseRef;
    if (exact) {
      await fetchExactBase();
      baseRef = `origin/${base}`;
    } else if (governed) {
      baseRef = tracking;
      if (noFetch) requireFact(oid(baseRef) === expectedBase, 'no-fetch requires the verified tracking OID');
      if (!noFetch && (oid(baseRef) !== expectedBase || !receipt && (opts.stage === 'merge' || prePr))) {
        const fetch = isolatedFetch(repo, `refs/heads/${branchBase}`, tracking, env);
        await mutate(fetch, 'fetch');
      }
      requireFact(oid(tracking) === expectedBase, 'fetched tracking head differs from the reserved base');
    } else {
      if (!noFetch) {
        const fetched = git(['fetch', 'origin', '--prune'], { tolerate: true });
        if (fetched.status !== 0) fail(`fetch failed; refusing cached origin refs before merge: ${fetched.err || fetched.out}`);
      }
      baseRef = resolveBaseRef(worktree, base);
    }

    requireAbsent('MERGE_HEAD');
    requireAbsent('AUTO_MERGE');
    const preMergeHead = git(['rev-parse', '--verify', 'HEAD^{commit}']).out;
    const measuredRef = exact ? tracking : baseRef;
    const preMergeBase = git(['rev-parse', '--verify', `${measuredRef}^{commit}`]).out;
    requireFact(!exact || preMergeHead === initial && preMergeBase === expectedBase,
      'the worktree head or fetched base changed since the CI repair observation');
    const preMergeTree = git(['rev-parse', '--verify', `${preMergeHead}^{tree}`]).out;
    const incomingTree = git(['rev-parse', '--verify', `${preMergeBase}^{tree}`]).out;

    function boardPr(id) {
      try {
        const state = JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state.json'), 'utf8'));
        const n = Number(((state.tickets || state || {})[id] || {}).pr);
        return Number.isInteger(n) && n > 0 ? n : null;
      } catch { return null; }
    }

    function carryVerdict() {
      const postMergeHead = git(['rev-parse', 'HEAD'], { tolerate: true }).out;
      if (!preMergeHead || !postMergeHead || preMergeHead === postMergeHead) return null;
      const pr = boardPr(ticket);
      if (!pr) return null;
      const target = require('./architecture-target.cjs');
      let integrationBranch;
      try { integrationBranch = target.resolveIntegrationBranch({ projectRoot: path.resolve(graphDir, '../..'), repo: t.repo || null }); }
      catch {}
      const architecture = target.architectureTarget({ base, integrationBranch,
        epic: t.epic, ticketBranches: Object.values(tickets).filter(row => (row.repo || null) === (t.repo || null)).map(row => row.branch) });
      return { ticket, pr, carried: false, carry: architecture.required ? 're-owed' : 'skipped-by-target',
        architecture: architecture.status,
        reason: 'head moved; retained review remains history' };
    }

    const carryLine = (c) => (c.carried
      ? `The architecture verdict CARRIED onto ${c.to.slice(0, 7)} (${c.carry}). `
        + 'CI still re-runs — a green is measured against a base.'
      : `No verdict carried — ${c.reason}. Architecture review: ${c.architecture}.`);

    function conflictAdvice(recorded) {
      const action = `\`sentinel.cjs act ${ticket} --action base-merge --graph ${graph}\``;
      if (owner) return 'resolve them on their merits, then `git add` and commit the merge.';
      if (!guarded) return 'resolve them on their merits. This run recorded no conflict: to have the resolution verified, '
        + `run \`git merge --abort\` and use ${action}.`;
      if (!recorded) return 'resolve them on their merits. This run recorded no conflict, so no repair run continues the resolution.';
      if (prePr) return 'resolve them on their merits, `git add` and commit the merge. '
        + 'An uncommitted resolution is not continued before publication.';
      return 'resolve them on their merits and `git add` them, then commit the merge or leave it uncommitted, '
        + `and run ${action} again. The plan verification runs before anything is pushed.`;
    }

    function parentLanding() {
      if (owner) {
        if (!publishDetails.handoff_digest) return null;
        const handoff = controller.readMergeHandoff(owner, t.primary_parent, undefined, { publication: true });
        requireFact(handoff && digest(handoff) === publishDetails.handoff_digest, 'the publication repair parent handoff changed');
        return { head: handoff.parent.headOid, landing: handoff.landingOid };
      }
      const { landedParent } = require('./deliver-dispatch.cjs');
      return landedParent(repairStep, { graphDir: graph, parent: t.primary_parent, board: readBoard(graph)[t.primary_parent],
        planned: tickets[t.primary_parent]?.branch, repo: repo.slug, base: branchBase });
    }

    function repairStep(file, args) {
      return file === 'gh' ? ghProbe(worktree, args) : gitProbe(worktree, args, env).trim();
    }

    function mergedTree(result) {
      const [tree, ...rest] = result.raw.split('\0');
      return { tree, conflicted: rest.slice(0, rest.indexOf('')) };
    }

    // @invariant: A conflict found from the sealed base never turns into a silently clean result.
    async function requireConflictSurvives(applied) {
      const ordinary = await mutate(['merge-tree', '--write-tree', '--name-only', '-z', initial, expectedBase], 'resolve', true);
      requireFact(ordinary.status === 0 || ordinary.status === 1, `the ordinary merge is unreadable: ${ordinary.err}`);
      const sealedSide = mergedTree(applied);
      const olderSide = mergedTree(ordinary);
      const differing = git(['diff', '--no-renames', '--name-only', '-z', sealedSide.tree, olderSide.tree]).raw.split('\0');
      const dropped = [...new Set([...sealedSide.conflicted, ...differing.filter(Boolean)])]
        .filter(name => !olderSide.conflicted.includes(name) || !owns(name) && sealedSide.conflicted.includes(name));
      requireFact(!dropped.length, 'the child conflicts with later epic work from its sealed base and an ordinary merge '
        + `would hide that, so nothing was merged: ${dropped.join(', ')}`);
    }

    // @contract: a sealed base replaces the merge base only when the landing of the parent it came from is proven.
    async function applyFromSealedBase() {
      const sealed = publishDetails?.artifact_base_oid;
      if (opts.stage !== 'pre-pr-merge' || !OID.test(sealed || '')
          || ancestor(sealed, expectedBase) || !ancestor(sealed, initial)) return false;
      const { containedIn } = require('./deliver-dispatch.cjs');
      const parent = parentLanding();
      if (!parent || !OID.test(parent.landing || '')
          || git(['merge-base', '--is-ancestor', parent.landing, expectedBase], { tolerate: true }).status !== 0
          || !containedIn(repairStep, repo.slug, sealed, parent.head)) return false;
      const shared = git(['merge-base', '--all', initial, expectedBase], { tolerate: true });
      if (shared.status !== 0 || !shared.out.split('\n').every(commit => ancestor(commit, sealed))) return false;
      const applied = await mutate(['merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${sealed}`,
        initial, expectedBase], 'resolve', true);
      if (applied.status === 129) return false;
      if (applied.status === 1) {
        await requireConflictSurvives(applied);
        return false;
      }
      requireFact(applied.status === 0, `the child changes could not be applied from the sealed base: ${applied.err}`);
      const commit = (await mutate(['commit-tree', mergedTree(applied).tree, '-p', initial, '-p', expectedBase,
        ...(requiresSignature() ? ['-S'] : []), '-m', `Merge ${tracking} into ${branch}`], 'resolve')).out;
      await mutate(['merge', '--ff-only', '--no-edit', '--no-autostash', commit], 'merge');
      return true;
    }

    const sealedApplied = await applyFromSealedBase();
    const merge = sealedApplied ? { status: 0, out: '' } : await mutate(['merge', '--no-edit', ...(!governed ? [] : ['--no-autostash']),
      ...(guarded && requiresSignature() ? ['--no-ff'] : []), exact ? preMergeBase : baseRef], 'merge', true);
    if (merge.status === 0) {
      const msg = /Already up to date/i.test(merge.out) ? 'already up to date' : 'merged cleanly';
      return finishMerge(preMergeHead, preMergeBase, repaired => {
        const carry = prePr ? null : carryVerdict();
        if (asJson) console.log(JSON.stringify({ ticket, base: baseRef, requested_base: base, result: msg, taken_from_base: [], unresolved: [], contested: [], ...repaired, carry }, null, 2));
        else {
          console.log(`base-merge: ${ticket} — ${msg} with ${baseRef}`);
          if (carry) console.log(carryLine(carry));
        }
      });
    }

    function nulPaths(result) {
      if (!result.raw) return [];
      if (!result.raw.endsWith('\0')) fail('unterminated Git path evidence; not guessing');
      const paths = result.raw.slice(0, -1).split('\0');
      if (paths.some(p => !p)) fail('empty Git path evidence; not guessing');
      return paths;
    }
    const conflicted = nulPaths(git(['diff', '--name-only', '-z', '--diff-filter=U']));
    if (!conflicted.length) {
      const refuse = reason => fail(`git merge failed but reported no conflicted paths — not guessing: ${reason}\n${merge.err || merge.out}`);
      if (git(['rev-parse', '--verify', 'HEAD^{commit}']).out !== preMergeHead
          || (!governed && resolveBaseRef(worktree, base) !== baseRef)
          || git(['rev-parse', '--verify', `${measuredRef}^{commit}`]).out !== preMergeBase)
        refuse('merge pins changed');
      const mergeHeadPath = git(['rev-parse', '--git-path', 'MERGE_HEAD']).out;
      let pending;
      try { pending = fs.readFileSync(path.resolve(worktree, mergeHeadPath), 'utf8'); }
      catch { refuse('missing MERGE_HEAD'); }
      if (pending !== `${preMergeBase}\n`) refuse('MERGE_HEAD does not match the single pinned base');
      const automatic = git(['rev-parse', '--verify', 'AUTO_MERGE^{tree}']).out;
      const index = (await mutate(['write-tree'], 'resolve')).out;
      if (index !== preMergeTree) refuse('resolved whole tree changed');
      const unstaged = git(['diff', '--quiet'], { tolerate: true });
      if (unstaged.status !== 0) refuse('unstaged tracked changes or failed Git evidence');
      const history = git(['log', '--skip=1', '--max-count=1000', '--format=%H %T', preMergeHead]).out.split('\n');
      if (!history.some(row => row.split(' ')[1] === incomingTree)) refuse('incoming full tree absent from bounded candidate ancestry');
      const paths = nulPaths(git(['diff', '--no-renames', '--name-only', '-z', automatic, index, '--']));
      if (!paths.length || !paths.every(owns)) refuse('missing or unowned AUTO_MERGE resolution paths');
      if (git(['rev-parse', '--verify', 'HEAD^{commit}']).out !== preMergeHead
          || (!governed && resolveBaseRef(worktree, base) !== baseRef)
          || git(['rev-parse', '--verify', `${measuredRef}^{commit}`]).out !== preMergeBase
          || (await mutate(['write-tree'], 'resolve')).out !== preMergeTree
          || fs.readFileSync(path.resolve(worktree, mergeHeadPath), 'utf8') !== `${preMergeBase}\n`)
        refuse('merge evidence moved before commit');
      await mutate(['commit', '--no-edit'], 'commit');
      const actual = git(['rev-parse', '--verify', 'HEAD^{commit}']).out;
      if (git(['show', '-s', '--format=%P', actual]).out !== `${preMergeHead} ${preMergeBase}`
          || git(['show', '-s', '--format=%T', actual]).out !== preMergeTree)
        fail(`merge commit ${actual} exists but its tree or parents differ; refused`);
      let clean;
      try { clean = statusIgnoringScratch(worktree, { untracked: 'no' }); }
      catch { fail(`merge commit ${actual} exists but tracked cleanliness failed; refused`); }
      if (!clean.ok || clean.entries.length) fail(`merge commit ${actual} exists but tracked changes remain; refused`);
      return finishMerge(preMergeHead, preMergeBase, repaired => {
        const carry = prePr ? null : carryVerdict();
        const payload = { ticket, base: baseRef, requested_base: base, result: 'resolved without content changes',
          taken_from_base: [], unresolved: [], contested: [], ...repaired, carry };
        if (asJson) console.log(JSON.stringify(payload, null, 2));
        else console.log(`base-merge: ${ticket} — ${payload.result} with ${baseRef}`);
      });
    }

    const taken = [];
    const real = [];
    const contested = [];
    for (const p of conflicted) {
      if (owns(p)) {
        real.push(p);
        const claims = contestedBy(p);
        if (claims.length) contested.push({ path: p, also_claimed_by: claims });
        continue;
      }
      const co = await mutate(['checkout', exact ? preMergeBase : baseRef, '--', p], 'resolve', true);
      if (co.status === 0) { await mutate(['add', '--', p], 'resolve'); taken.push(p); continue; }
      const rm = await mutate(['rm', '-q', '--', p], 'resolve', true);
      if (rm.status === 0) { taken.push(p); continue; }
      real.push(p);
    }

    if (real.length) {
      const recorded = guarded && real.every(owns);
      if (recorded) saveReceipt({ conflicts: real, conflict_index: conflictEvidence(real) });
      const payload = { ticket, base: baseRef, requested_base: base, result: 'conflicts remain', taken_from_base: taken, unresolved: real, contested, carry: null };
      const advice = conflictAdvice(recorded);
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
        if (!owner) console.error(`base-merge: ${ticket} — conflicts remain in ${real.join(', ')}: ${advice}`);
      } else {
        console.error(`base-merge: ${ticket} — ${taken.length} path(s) taken from ${baseRef}, ${real.length} REAL conflict(s) left:`);
        for (const p of real) console.error(`  - ${p}`);
        console.error('');
        console.error('These are files the ticket declares, so its side is not a stale snapshot —');
        console.error(advice);
        console.error('The merge is deliberately left in progress; nothing was committed.');
        if (contested.length) {
          console.error('');
          console.error('Ownership of these is CONTESTED — another ticket claims them through a wildcard');
          console.error('declaration, so the other side of the conflict may be its work and not a stale');
          console.error('snapshot. Read it before you pick a side:');
          for (const c of contested) console.error(`  - ${c.path}: also claimed by ${c.also_claimed_by.join(', ')}`);
        }
      }
      return 1;
    }

    await mutate(['commit', '--no-edit'], 'commit');
    return finishMerge(preMergeHead, preMergeBase, repaired => {
      const carry = prePr ? null : carryVerdict();
      const payload = { ticket, base: baseRef, requested_base: base, result: 'resolved mechanically', taken_from_base: taken, unresolved: [], contested: [], ...repaired, carry };
      if (asJson) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(`base-merge: ${ticket} — merged ${baseRef}; ${taken.length} undeclared path(s) taken from the base:`);
        for (const p of taken) console.log(`  - ${p}`);
        console.log('Push without --force. The PR diff now narrows to this ticket\'s own work.');
        if (carry) console.log(carryLine(carry));
      }
    });
  }

  const operation = selector || `legacy-repair-${ticket}`;
  const outcome = governed ? await gitLifetime(repo, operation, protectedRepair) : await mergeWork();
  if (!outcome?.run) return outcome;
  // @invariant: plan commands run here, with the shared Git lock released.
  try {
    verified = { head: outcome.run.head,
      fields: verifyMergedCommit({ ...outcome.run, ticket, row: t, worktree, declared }) };
  } catch (error) {
    if (!outcome.optional) throw error;
    console.error(`base-merge: ${error.message}`);
    verified = { head: outcome.run.head, fields: {} };
  }
  const resume = outcome.confirm || protectedRepair;
  const finished = governed ? await relock(repo, operation, resume) : await resume();
  requireFact(!finished?.run, 'the merged commit changed during verification; nothing was recorded or pushed');
  return finished;
}

module.exports = Object.freeze({ dutyContext, gitEnvironment, gitArgs, gitLifetime, gitProbe, includesBase,
  isolatedFetch, livePull, refAuthority, remoteOid, requireFact, ticketPulls, ghProbe, settleUnpublishedRepair,
  settleIdleRepair, claimRepairDuty, passingEvidence, verificationPlan, verificationStateRoot });

async function cli(argv) {
  const pending = {};
  try { return await main(argv, pending); }
  catch (error) {
    await settleRefused(pending.repair, error);
    throw error;
  }
}

if (require.main === module) cli(process.argv.slice(2)).then(code => {
  process.exitCode = code || 0;
}).catch(error => {
  console.error(`base-merge: ${error.message}`);
  process.exitCode = error.exitCode || 2;
});
