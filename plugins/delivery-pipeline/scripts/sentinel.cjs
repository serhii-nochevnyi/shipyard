#!/usr/bin/env node
'use strict';

// The PR SENTINEL's deterministic core — the "вартовий" that stays behind on the
// open PRs while the main delivery loop cascades on to the next tickets.
//
//   sentinel.cjs duty   [--json] [--parked a,b] [--scope a,b]
//   sentinel.cjs merge  <ticket|--all> [--dry-run] [--json]
//   sentinel.cjs report [--json] [--parked a,b] [--since <iso>]
//
// WHY THIS IS CODE AND NOT PROSE. Two things kept going wrong once delivery was
// allowed to move on while PRs were still red:
//
//   1. Nobody owned the tail. The main loop left a PR in `waiting: ci` and, with
//      the front empty, declared a fixpoint — green, approved, unmerged PRs sat
//      there and the epic branch stayed empty. `duty` names the owner of every
//      open PR and prints `sentinel: clear|NOT clear`, which is the sentinel's
//      own stop condition (front.cjs is the run's).
//   2. "Merge it into the epic" is a mechanical decision that an agent must not
//      be trusted to improvise. `merge` re-checks the gate against LIVE GitHub
//      (not the cached snapshot) and refuses on anything unproven — and it can
//      only ever merge into the STACK (the phase epic or a parent ticket
//      branch). Landing on the integration branch stays a human's call, always.
//
// Ticket PRs merge with --squash and the branch is NOT deleted here: the reaper
// owns deletion and only acts on `reapable`, because a cascade child may still
// be based on that branch.

const fs = require('fs');
const path = require('path');
const { diagnostic, runBounded, timeoutFromEnv } = require(path.join(__dirname, 'command-runner.cjs'));
const { loadConfig } = require(path.join(__dirname, 'pipeline-config.cjs'));
const { reviewFreshness, effectiveBotPolicy, isHumanHeadApproval } = require(path.join(__dirname, 'reviewers.cjs'));
const { withLock, lockDirFor, writeAtomic } = require(path.join(__dirname, 'lock.cjs'));
const reviewSignatures = require(path.join(__dirname, 'review-signature.cjs'));
const { classify, runIdOf, stateBucket, unavailableNote, CHECK_FIELDS } = require(path.join(__dirname, 'check-state.cjs'));
// The checkpoint predicates live in front.cjs and are imported, not copied.
// A `checkpointParentOf` used to exist here AND there, and the standing rule — the
// board must never offer what the guard refuses — was held by nothing but the
// two texts happening to match. front.cjs is the home because it is pure and
// importable; this file parses argv and can exit at load, so the dependency
// only runs in one direction. (Its CLI is behind `require.main`, so requiring
// it here executes nothing.)
// …and `noCiHold`/`NO_CI_WHY` for the same reason again: "a PR where nothing ran
// is not a green PR" withholds `merge` HERE and its bucket THERE, so the two
// must read one predicate and quote one sentence or the board offers what the
// guard refuses.
// …and `reviewStandsAlone`/`baseMoved` for the third and fourth time: a
// CHANGES_REQUESTED with no thread left is a PERSON's here and `waiting.human`
// there, and a base that has MOVED is `base-merge` here and a `fix` entry there.
// Both were rules the two files could only have held by their texts happening to
// match, which is the way they have already failed twice.
const {
  needsHuman, checkpointParentOf: checkpointParentIn, noCiHold, NO_CI_WHY,
  reviewStandsAlone, REVIEW_STANDS_WHY, baseMoved, baseMergeWhy, dependencyDigest,
  authenticateEpicObserver, graphEpicRecords, readEpicView, requiresEpicBinding,
} = require(path.join(__dirname, 'front.cjs'));
const { createRepositoryEffectStore, epicKey } = require('./run-store.cjs');
const { bindEpic, bindRemotePrTarget, createRunController, digest, runEffectCommand, effectProcessPresent,
  guardedPrCanContinue, guardedPrUnsubmitted, reviewRequestCanContinue, reviewRequestIntent } = require('./run-controller.cjs');
const { normalizeTicketId, projectPhaseDependencies, samePhase } = require('./phase-dependencies.cjs');
const { matchPositiveTicketPr, sameRepo, validOid, verifiesPrBinding } = require('./ticket-pr-match.cjs');
const { readLedger } = require('./pr-ledger.cjs');
const { REPO_SLUG } = require('./repo-resolve.cjs');
// …and the second shared predicate, in its own module for the same reason: this
// file used to own it outright, so `computeFront` had no `waiting.parent` bucket
// and offered the tickets the guard was refusing. It lives next door rather than
// in front.cjs because front.cjs imports it too, and one direction is the whole
// property. The binding is below, where PARKED exists.
const {
  parentIsMoving: parentIsMovingIn,
  limbBaseOf: limbBaseOfIn,
  limbRemedy: limbRemedyIn,
  diamondHoldOf: diamondHoldIn,
  diamondHoldWhy,
} = require(path.join(__dirname, 'parent-moving.cjs'));

function currentReviewAdmission(input) {
  return require('./gate-trailer.cjs').verifyCurrentReviews(input);
}

module.exports = Object.freeze({ currentReviewAdmission });

async function main() {
const repair = require('./base-merge.cjs');
const admission = require('./epic-admission.cjs');
const actions = new Set(['base-merge', 'push', 'reconcile', 'rerun', 'undraft', 'rerequest', 'merge', 'retarget',
  'ci-fix', 'review-fix', 'arch-review', 'finalize']);
const GH_TIMEOUT_MS = timeoutFromEnv('SHIPYARD_GH_TIMEOUT_MS', 60_000, 5 * 60_000);
const REVIEWER_TIMEOUT_MS = timeoutFromEnv('SHIPYARD_REVIEWER_TIMEOUT_MS', 120_000, 10 * 60_000);
const argv = process.argv.slice(2);
const gitEnv = repair.gitEnvironment();
Object.assign(process.env, gitEnv);
const GRAPH_DIR = require('./graph-dir.cjs').resolveGraphDir(argv).dir;
const ROOT = path.resolve(GRAPH_DIR, '..', '..');
const TICKETS = path.join(GRAPH_DIR, 'tickets.json');
const STATE = path.join(GRAPH_DIR, 'delivery-state.json');
const JOURNAL = path.join(GRAPH_DIR, 'delivery-log.jsonl');
const REVIEW_HISTORY = path.join(GRAPH_DIR, 'review-observations.json');

function fail(msg, code = 1) {
  console.error(`sentinel: ${msg}`);
  process.exit(code);
}

// ── argv ────────────────────────────────────────────────────────────────────
const cmd = argv[0];
const asJson = argv.includes('--json');
const dryRun = argv.includes('--dry-run');
const listFlag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? [] : String(argv[i + 1] || '').split(',').map((s) => s.trim()).filter(Boolean);
};
const valueFlag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? null : argv[i + 1] || null;
};

const runtime = valueFlag('runtime') || process.env.SHIPYARD_RUNTIME || null;

if (cmd === 'act') {
  if (!actions.has(valueFlag('action'))) fail('unknown Sentinel action', 2);
  const positionals = new Set(['action', 'graph', 'guard', 'duty', 'run', 'scope', 'parked', 'epic-binding', 'runtime']);
  const allowed = new Set();
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i].slice(2);
    if (!argv[i].startsWith('--') || allowed.has(key) || !positionals.has(key) && key !== 'json') {
      fail(`unknown or repeated Sentinel action argument ${argv[i]}`, 2);
    }
    allowed.add(key);
    if (positionals.has(key) && (!argv[++i] || argv[i].startsWith('--'))) fail(`--${key} requires a value`, 2);
  }
  if (allowed.has('duty') && !['base-merge', 'push', 'reconcile'].includes(valueFlag('action'))) {
    fail('this action does not accept a repair duty selector', 2);
  }
}
if (!['duty', 'merge', 'report', 'legacy-retarget', 'act'].includes(cmd)) {
  console.error('usage: sentinel.cjs <duty|merge <ticket|--all>|report> [--json] [--dry-run] [--parked a,b] [--scope a,b] [--runtime codex|claude] [--since <iso>]\n'
    + '       sentinel.cjs act <ticket> --action <action> --graph <dir> [--guard <id>]');
  process.exit(2);
}

// ── inputs ──────────────────────────────────────────────────────────────────
function readJson(file, what) {
  if (!fs.existsSync(file)) fail(`missing ${path.relative(ROOT, file)} — run state-sync.cjs first (${what})`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(`${path.relative(ROOT, file)} is not valid JSON (${e.message})`);
  }
}

const effectEvidence = new Map();
const controller = createRunController({ observeEffect: ({ local, claim }) => effectEvidence.get((claim || local).intent_id) });
const epicReference = argv.includes('--epic-binding') ? valueFlag('epic-binding') : process.env.SHIPYARD_EPIC_BINDING;
let epicBinding;
let epicScope;
let owner;
let upgradedLegacy = false;
let epicView;
let tickets;
let state;
let ledger;
function recoverWithSentinel() {
  return 'use sentinel.cjs merge <parent-ticket|--all> --graph <graph> --epic-binding <current-binding>';
}
if (cmd !== 'legacy-retarget') try {
  const graph = readJson(TICKETS, 'the ticket graph');
  tickets = graph.tickets || {};
  if (epicReference || argv.includes('--epic-binding')) {
    const observing = cmd === 'act' && valueFlag('action') === 'reconcile' && !dryRun;
    if (observing) {
      owner = controller.attachEpic(GRAPH_DIR, epicReference, { publication: true });
      epicBinding = owner;
    } else epicBinding = authenticateEpicObserver(GRAPH_DIR, epicReference);
    if (argv.includes('--epic-binding') && process.env.SHIPYARD_EPIC_BINDING) {
      const inherited = observing
        ? controller.attachEpic(GRAPH_DIR, process.env.SHIPYARD_EPIC_BINDING, { publication: true })
        : authenticateEpicObserver(GRAPH_DIR, process.env.SHIPYARD_EPIC_BINDING);
      if (digest(inherited) !== digest(epicBinding)) throw new Error('conflicting epic bindings');
    }
    epicScope = bindEpic({ graphDir: GRAPH_DIR, phase: epicBinding.phase });
    const stored = controller.readEpic(epicScope);
    upgradedLegacy = stored.mode === 'legacy' && stored.restart?.stage === 'complete';
    if (observing && stored.mode !== 'active' && !upgradedLegacy) {
      epicView = { authorizedIds: stored.membership,
        front: { parked: { blocked: [] }, actionable: {} } };
      state = readJson(STATE, 'the delivery state');
      ledger = readLedger(GRAPH_DIR).entries;
    } else {
      epicView = readEpicView({ graphDir: GRAPH_DIR, epicBinding });
      if (!epicView.ok) throw new Error(epicView.reason);
      const records = graphEpicRecords(GRAPH_DIR).filter(record => record.mode === 'active');
      const projection = projectPhaseDependencies(tickets, new Set(records));
      if (projection.errors.length || epicView.authorizedIds.some(id =>
        epicView.state[id].dependency_digest !== dependencyDigest(projection.tickets[id]))) {
        throw new Error('the graph changed during the epic view read');
      }
      tickets = projection.tickets;
      state = epicView.state;
      ledger = readLedger(GRAPH_DIR).entries;
      if (['merge', 'act'].includes(cmd) && !dryRun && !owner) {
        owner = controller.attachEpic(GRAPH_DIR, epicBinding, { publication: upgradedLegacy });
      }
    }
  } else {
    state = readJson(STATE, 'the delivery state');
    ledger = readLedger(GRAPH_DIR).entries;
  }
} catch (error) {
  fail(error.message, 3);
}
const { config: cfg, valid: CFG_VALID, error: CFG_ERROR } = loadConfig(ROOT);
const legacyGraphProtected = !epicBinding && requiresEpicBinding(GRAPH_DIR, { includeWorktrees: true });
const remoteContext = epicBinding ? { cwd: ROOT, env: { ...gitEnv, GH_HOST: 'github.com',
  SHIPYARD_EPIC_BINDING: JSON.stringify(epicBinding) } } : {};

// A CONFIGURATION THAT DOES NOT PARSE PERMITS NO MUTATION (ADR-004 D2, audit
// F03). The guard is the loudest case of that rule: `loadConfig` reports the
// defaults for readers, and this file's whole mandate — merge, and the dispatch
// decisions `duty` hands out — used to be taken FROM those defaults. A truncated
// config that said `auto_merge: off` therefore resolved to `epic` and the guard
// squashed PRs under a policy the file forbade, with the warning dropped on the
// floor one line above.
//
// Defaults are for an ABSENT file. Unparseable means the project's policy is
// unknown, and an unknown policy authorizes nothing. There is deliberately no
// `--allow-defaults`: the fix is the file.
const CONFIG_REFUSAL = CFG_VALID ? null
  : `config unreadable: ${CFG_ERROR.relative} — ${CFG_ERROR.message} — fix it before any merge`;

// auto_merge is only meaningful in epic-stacked: in direct-to-main a ticket PR
// targets the integration branch itself, and that merge is a human's.
const AUTO_MERGE = CFG_VALID && cfg.auto_merge === 'epic' && cfg.integration_mode === 'epic-stacked';
const AUTO_MERGE_WHY = !CFG_VALID
  ? CONFIG_REFUSAL
  : cfg.auto_merge !== 'epic'
    ? 'pipeline.auto_merge is off'
    : cfg.integration_mode !== 'epic-stacked'
      ? `integration_mode is ${cfg.integration_mode} — ticket PRs target the integration branch, which only a human merges`
      : null;

// ── gh plumbing ─────────────────────────────────────────────────────────────
function gh(args, { tolerate = false } = {}) {
  const result = runBounded('gh', args, { timeoutMs: GH_TIMEOUT_MS, ...remoteContext });
  if (!result.error && result.status === 0) return result.stdout;
  const detail = diagnostic(result);
  if (tolerate) return { error: detail };
  fail(`gh ${args.slice(0, 4).join(' ')} failed: ${detail}`);
}
const repoArg = (repo) => (repo ? ['--repo', repo] : []);
// The repo-qualified REST prefix, in state-sync.cjs's spelling rather than a
// second one. `gh api` does NOT accept `--repo`, and its `{owner}/{repo}`
// placeholders resolve from the CURRENT repository — so a foreign-repo call
// built with `repoArg` measured the wrong repository or simply errored. Every
// `gh api <path>` in this file goes through here.
const apiBase = (repo) => (repo ? `repos/${repo}` : 'repos/{owner}/{repo}');

function reviewCheckpointApproval(pr, repo) {
  if (!pr.headRefOid || !pr.author || !pr.author.login) return false;
  const out = gh(['api', `${apiBase(repo)}/pulls/${pr.number}/reviews`, '--paginate'], { tolerate: true });
  if (typeof out !== 'string') return false;
  let reviews;
  try { reviews = JSON.parse(out); } catch { return false; }
  if (!Array.isArray(reviews)) return false;
  let slug = repo;
  if (!slug) {
    const repoOut = gh(['repo', 'view', '--json', 'owner,name'], { tolerate: true });
    if (typeof repoOut === 'string') {
      try {
        const value = JSON.parse(repoOut);
        if (value.owner && value.owner.login && value.name) slug = `${value.owner.login}/${value.name}`;
      } catch { /* @contract: an unreadable repo identity cannot match a repo-specific bot list. */ }
    }
  }
  if (!slug) return false;
  const bots = effectiveBotPolicy(slug, undefined, ROOT);
  for (const review of reviews) {
    if (!review || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    if (!Number.isFinite(Date.parse(review.submitted_at || ''))) return false;
  }
  // @contract: freshness is a separate refusal; positive human identity and head binding are required as well.
  const freshness = reviewFreshness({ ...pr, reviewDecision: 'APPROVED' }, reviews, true, bots, slug);
  return freshness.fresh && freshness.approved_reviews.some((review) =>
    isHumanHeadApproval(review, pr.headRefOid, pr.author, bots));
}

function reviewCheckpointReady(s) {
  if (!s.pr) return false;
  const repo = s.repo || null;
  const out = gh(['pr', 'view', String(s.pr), ...repoArg(repo), '--json',
    'number,state,headRefOid,reviewDecision,author'], { tolerate: true });
  if (typeof out !== 'string') return false;
  try {
    const pr = JSON.parse(out);
    return pr.state === 'OPEN' && reviewCheckpointApproval(pr, repo);
  } catch { return false; }
}

// @invariant: an unreadable compare is null, never zero.
function behindBy(base, head, repo) {
  const out = gh(['api', `${apiBase(repo)}/compare/${head}...${base}`, '--jq', '.ahead_by'], { tolerate: true });
  const n = typeof out === 'string' ? parseInt(out.trim(), 10) : NaN;
  return Number.isFinite(n) ? n : null;
}

// ── did the epic actually RECEIVE it? (ADR-006 D3) ──────────────────────────
// The invariant PR #52 violated in silence: a ticket reads `merged`, its PR
// reads merged, every board is telling the truth about its own subject, and the
// epic does not contain the work. Nothing in the conveyor asserted it, so
// nothing was ever going to notice — the detection for the whole class is one
// question asked after every squash.
//
const { owns, parse, literalPrefix, segMatch } = require(path.join(__dirname, 'path-owner.cjs'));
const repoResolver = require(path.join(__dirname, 'repo-resolve.cjs'));
const REACHABILITY_MAX_BUFFER = 64 * 1024 * 1024;

function gitResult(repo, args) {
  return runBounded('git', repair.gitArgs(repo, args), {
    timeoutMs: GH_TIMEOUT_MS,
    maxBuffer: REACHABILITY_MAX_BUFFER,
    env: gitEnv,
  });
}

function gitRoot(candidate) {
  const result = gitResult(candidate, ['rev-parse', '--show-toplevel']);
  if (result.error || result.status !== 0 || !result.stdout.trim()) return null;
  return path.resolve(result.stdout.trim());
}

function localCheckout(repo, ticket) {
  const root = gitRoot(ROOT);
  if (!repo) return root;
  if (root && !Object.hasOwn(cfg.repos || {}, repo)) {
    const origin = gitResult(root, ['remote', 'get-url', 'origin']);
    if (!origin.error && origin.status === 0 && repoResolver.normalizeOrigin(origin.stdout.trim()) === repo.toLowerCase()) {
      return root;
    }
  }
  try {
    const resolved = repoResolver.resolveRepository({ repo, ticket, config: cfg, projectRoot: ROOT });
    return resolved.executable ? resolved.repository_root : null;
  } catch { return null; }
}

function pathspecsForDeclared(declared) {
  const pathspecs = new Set();
  const rootGlobs = [];
  for (const declaration of declared) {
    if (declaration.startsWith('/') || declaration.split('/').includes('..')) {
      return { error: `unsafe declared path ${JSON.stringify(declaration)}` };
    }
    const parsed = parse(declaration);
    if (parsed.error) return { error: `${declaration}: ${parsed.error}` };
    if (parsed.kind === 'glob') {
      const prefix = literalPrefix(declaration);
      if (prefix) pathspecs.add(`:(literal)${prefix}`);
      else rootGlobs.push(declaration);
    } else {
      pathspecs.add(`:(literal)${declaration.replace(/\/\*\*$/, '').replace(/\/+$/, '')}`);
    }
  }
  return { pathspecs: [...pathspecs], rootGlobs };
}

function gitTreeBlobs(repo, ref, declared) {
  const scoped = pathspecsForDeclared(declared);
  if (scoped.error) return scoped;
  const pathspecs = new Set(scoped.pathspecs);
  if (scoped.rootGlobs.length) {
    const root = gitResult(repo, ['ls-tree', '-z', ref]);
    if (root.error || root.status !== 0) return { error: `git ls-tree root failed: ${diagnostic(root)}` };
    for (const record of root.stdout.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab === -1) return { error: 'git ls-tree answered malformed root output' };
      const [, type] = record.slice(0, tab).split(' ');
      const entry = record.slice(tab + 1);
      for (const declaration of scoped.rootGlobs) {
        const parsed = parse(declaration);
        if (parsed.segs.length === 1 && type === 'blob' && owns(declaration, entry)) {
          pathspecs.add(`:(literal)${entry}`);
        } else if (parsed.segs.length > 1 && type === 'tree' && segMatch(parsed.segs[0], entry)) {
          pathspecs.add(`:(literal)${entry}`);
        }
      }
    }
  }
  if (!pathspecs.size) return { blobs: new Map() };
  const result = gitResult(repo, ['ls-tree', '-r', '-z', ref, '--', ...pathspecs]);
  if (result.error || result.status !== 0) return { error: `git ls-tree failed: ${diagnostic(result)}` };
  const blobs = new Map();
  for (const record of result.stdout.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) return { error: 'git ls-tree answered malformed output' };
    const [, type, sha] = record.slice(0, tab).split(' ');
    const file = record.slice(tab + 1);
    if (type === 'blob' && sha && declared.some((declaration) => owns(declaration, file))) blobs.set(file, sha);
  }
  return { blobs };
}

function apiJson(endpoint) {
  const out = gh(['api', endpoint], { tolerate: true });
  if (typeof out !== 'string') {
    const error = (out && out.error) || 'gh api did not answer';
    return /\b404\b|not found/i.test(error) ? { absent: true } : { error };
  }
  let json;
  try { json = JSON.parse(out); } catch (error) { return { error: `API answered unparseable JSON (${error.message})` }; }
  if (json && json.truncated === true) return { error: 'truncated listing' };
  return { json };
}

function apiContents(ref, itemPath, repo) {
  const suffix = itemPath
    ? `/${itemPath.split('/').map((segment) => encodeURIComponent(segment)).join('/')}`
    : '';
  return apiJson(`${apiBase(repo)}/contents${suffix}?ref=${encodeURIComponent(ref)}`);
}

function apiTreeBlobs(treeSha, rootPath, repo, blobs, seen = new Set()) {
  if (seen.has(treeSha)) return { error: 'tree response contains a repeated directory' };
  seen.add(treeSha);
  const result = apiJson(`${apiBase(repo)}/git/trees/${encodeURIComponent(treeSha)}`);
  if (result.error) return result;
  if (result.absent) return { error: 'directory tree could not be read' };
  if (!result.json || !Array.isArray(result.json.tree)) return { error: 'git/trees answered no `tree` array' };
  for (const entry of result.json.tree) {
    if (!entry || typeof entry.path !== 'string') return { error: 'git/trees answered a malformed entry' };
    const file = path.posix.join(rootPath, entry.path);
    if (entry.type === 'blob') {
      if (typeof entry.sha !== 'string') return { error: 'git/trees answered a blob with no sha' };
      blobs.set(file, entry.sha);
    } else if (entry.type === 'tree') {
      if (typeof entry.sha !== 'string') return { error: 'git/trees answered a directory with no sha' };
      const nested = apiTreeBlobs(entry.sha, file, repo, blobs, seen);
      if (nested.error) return nested;
    }
  }
  return { blobs };
}

function apiDirectoryBlobs(ref, entries, repo, blobs) {
  if (entries.length >= 1000) return { error: 'truncated listing' };
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string') return { error: 'contents answered a malformed directory entry' };
    if (entry.type === 'file') {
      if (!entry.submodule_git_url) {
        if (typeof entry.sha !== 'string') return { error: 'contents answered a file with no sha' };
        blobs.set(entry.path, entry.sha);
      }
    } else if (entry.type === 'dir') {
      if (typeof entry.sha !== 'string') return { error: 'contents answered a directory with no sha' };
      const nested = apiTreeBlobs(entry.sha, entry.path, repo, blobs);
      if (nested.error) return nested;
    }
  }
  return { blobs };
}

function apiPathBlobs(ref, declared, repo) {
  const blobs = new Map();
  for (const declaration of declared) {
    if (declaration.startsWith('/') || declaration.split('/').includes('..')) {
      return { error: `unsafe declared path ${JSON.stringify(declaration)}` };
    }
    const parsed = parse(declaration);
    if (parsed.error) return { error: `${declaration}: ${parsed.error}` };
    if (parsed.kind !== 'glob') {
      const itemPath = declaration.replace(/\/\*\*$/, '').replace(/\/+$/, '');
      const result = apiContents(ref, itemPath, repo);
      if (result.error) return result;
      if (result.absent) continue;
      if (Array.isArray(result.json)) {
        const nested = apiDirectoryBlobs(ref, result.json, repo, blobs);
        if (nested.error) return nested;
      } else if (result.json && ['file', 'symlink'].includes(result.json.type)) {
        if (!result.json.submodule_git_url) {
          if (typeof result.json.sha !== 'string' || typeof result.json.path !== 'string') {
            return { error: 'contents answered a file with no path or sha' };
          }
          blobs.set(result.json.path, result.json.sha);
        }
      } else {
        return { error: 'contents answered neither a file nor a directory' };
      }
      continue;
    }

    const starIndex = parsed.segs.findIndex((segment) => segment.includes('*'));
    const parent = parsed.segs.slice(0, starIndex).join('/');
    const listing = apiContents(ref, parent, repo);
    if (listing.error) return listing;
    if (listing.absent) {
      if (!parent) return { error: 'repository root listing could not be read' };
      continue;
    }
    if (!Array.isArray(listing.json)) return { error: 'contents answered no directory listing' };
    if (listing.json.length >= 1000) return { error: 'truncated listing' };
    for (const entry of listing.json) {
      if (!entry || typeof entry.path !== 'string' || typeof entry.name !== 'string') {
        return { error: 'contents answered a malformed directory entry' };
      }
      if (!segMatch(parsed.segs[starIndex], entry.name)) continue;
      if (starIndex === parsed.segs.length - 1) {
        if (entry.type === 'file' && !entry.submodule_git_url && typeof entry.sha === 'string'
            && owns(declaration, entry.path)) blobs.set(entry.path, entry.sha);
        continue;
      }
      if (entry.type !== 'dir') continue;
      const itemPath = path.posix.join(entry.path, ...parsed.segs.slice(starIndex + 1));
      const item = apiContents(ref, itemPath, repo);
      if (item.error) return item;
      if (item.absent) continue;
      if (item.json && item.json.type === 'file' && !item.json.submodule_git_url
          && typeof item.json.sha === 'string' && owns(declaration, item.json.path)) {
        blobs.set(item.json.path, item.json.sha);
      }
    }
  }
  return { blobs };
}

async function localTreeBlobs(checkout, pr, epic, declared, authorize, operation) {
  const scoped = pathspecsForDeclared(declared);
  if (scoped.error) return scoped;
  const repo = admission.repositoryAndRoot(checkout, gitEnv);
  const headSha = pr.headRefOid;
  if (!validOid(headSha) || !validBranch(epic)) throw new Error('the reachability heads are unverified');
  const nonce = digest(operation);
  const headRef = `refs/shipyard/reachability/${nonce}/head`;
  const epicRef = `refs/shipyard/reachability/${nonce}/epic`;
  return repair.gitLifetime(repo, operation, async run => {
    const expected = repair.remoteOid(repo, epic, gitEnv);
    if (!expected) throw new Error('the exact epic head is unavailable');
    const check = () => {
      if (digest(admission.repositoryAndRoot(checkout, gitEnv)) !== digest(repo)
          || repo.slug && !sameRepo(repo.slug, pr.repo)) throw new Error('the reachability checkout changed');
      authorize();
      repair.refAuthority(repo, epic, epicBinding);
      if (repair.remoteOid(repo, epic, gitEnv) !== expected) throw new Error('the epic moved during reachability verification');
    };
    const cleanup = [];
    try {
      for (const [source, ref, oid] of [[headSha, headRef, headSha], [`refs/heads/${epic}`, epicRef, expected]]) {
        const before = gitResult(checkout, ['rev-parse', '--verify', '--quiet', ref]);
        if (before.status === 0 && before.stdout.trim() === oid) {
          cleanup.push([ref, oid]);
          continue;
        }
        if (before.status !== 1 || before.stdout || before.stderr) throw new Error('the reachability scratch ref is held');
        const args = repair.isolatedFetch(repo, source, ref, gitEnv);
        cleanup.push([ref, oid]);
        const fetched = await run(args, { fetch: true, env: gitEnv, authorize: check });
        if (fetched.status !== 0 || repair.gitProbe(checkout, ['rev-parse', '--verify', `${ref}^{commit}`], gitEnv).trim() !== oid) {
          throw new Error('authorized scratch fetch did not establish the required commit');
        }
      }
      return { head: gitTreeBlobs(checkout, headRef, declared), epic: gitTreeBlobs(checkout, epicRef, declared) };
    } finally {
      for (const [ref, expectedOid] of cleanup) {
        const probe = gitResult(checkout, ['rev-parse', '--verify', '--quiet', ref]);
        if (probe.status === 1 && !probe.stdout && !probe.stderr) continue;
        if (probe.status !== 0 || probe.stdout.trim() !== expectedOid) throw new Error('reachability scratch cleanup requires exact ref evidence');
        const result = await run(['update-ref', '-d', ref, expectedOid], { env: gitEnv, authorize: check });
        if (result.status !== 0) throw new Error('the authorized scratch ref could not be retired');
      }
    }
  });
}

// `{ ok: true|false|null }` — reachable, an alarm, or an honest unknown — plus
// the paths and the reason. Never a refusal: the squash cannot be undone, so the
// value here is that the operator hears about it in the same breath.
async function epicReceived({ t, pr, repo, epic, ticket, handoff }) {
  const declared = (t.files || []).filter((f) => typeof f === 'string' && f.trim());
  if (!epic) return { ok: null, why: 'the ticket carries no epic (direct-to-main) — there is no epic that could have received it' };
  if (!declared.length) return { ok: null, epic, why: 'the ticket declares no files_modified — there is nothing to assert' };
  if (!pr.headRefOid) return { ok: null, epic, why: 'the live PR view reported no head sha, so the merged tree cannot be identified' };
  const checkout = localCheckout(repo, ticket);
  let head;
  let ep;
  if (checkout && handoff && owner) {
    try {
      const bound = { ...pr, repo: handoff.repository };
      const authorize = () => {
        const observed = handoffOf(ticket);
        const live = exactPr(handoff.repository, handoff.parent.number);
        if (!effectAuthority(live, ticket)
            || observed?.intentId !== handoff.intentId || observed.epic !== epic
            || observed.landingOid !== handoff.landingOid || live.state !== 'MERGED'
            || !sameSubject(live, handoff.parent, handoff.target) || live.mergeCommit?.oid !== observed.landingOid) {
          throw new Error('the verified landing or epic changed');
        }
      };
      const local = await localTreeBlobs(checkout, bound, epic, declared, authorize, 'reachability-' + handoff.intentId);
      if (!local.error && !local.head.error && !local.epic.error) ({ head, epic: ep } = local);
    } catch {}
  }
  if (checkout && !owner) {
    try {
      const observed = admission.repositoryAndRoot(checkout, gitEnv);
      const remote = repair.remoteOid(observed, epic, gitEnv);
      if (remote) {
        const headProof = gitTreeBlobs(checkout, pr.headRefOid, declared);
        const epicProof = gitTreeBlobs(checkout, remote, declared);
        if (!headProof.error && !epicProof.error) {
          head = headProof;
          ep = epicProof;
        }
      }
    } catch {}
  }
  if (!head || !ep) {
    head = apiPathBlobs(pr.headRefOid, declared, repo);
    if (head.error) return { ok: null, epic, why: `the merged head declared paths could not be read: ${head.error}` };
    ep = apiPathBlobs(epic, declared, repo);
    if (ep.error) return { ok: null, epic, why: `the ${epic} declared paths could not be read: ${ep.error}` };
  }

  const unreachable = [];
  let checked = 0;
  for (const decl of declared) {
    const paths = new Set([...head.blobs.keys(), ...ep.blobs.keys()].filter((p) => owns(decl, p)));
    for (const p of paths) {
      checked += 1;
      const headSha = head.blobs.get(p);
      const epicSha = ep.blobs.get(p);
      if (!headSha) unreachable.push({ path: p, declared_by: decl, why: 'absent from the merged head' });
      else if (!epicSha) unreachable.push({ path: p, declared_by: decl, why: 'absent from the epic' });
      else if (epicSha !== headSha) unreachable.push({ path: p, declared_by: decl, why: `a different blob in the epic (${epicSha.slice(0, 7)} ≠ ${String(headSha).slice(0, 7)})` });
    }
  }
  if (!checked) return { ok: null, epic, why: `no path in the merged tree is owned by any of the ${declared.length} declared entr${declared.length === 1 ? 'y' : 'ies'} — nothing was asserted` };
  if (!unreachable.length) return { ok: true, epic, checked, why: `all ${checked} declared path(s) are in ${epic} with the blob this merge landed` };

  // Unreachable, and there are two very different ways to get here. Landing on a
  // parent branch whose own PR is STILL OPEN is the cascade working as designed:
  // that PR carries this work onward, so the epic legitimately does not have it
  // yet. Asked LIVE, never off the board — the board is exactly what is stale in
  // the window this assertion exists for — and asked only when the base is not
  // the epic itself, because `pr list --head <epic>` would return the epic's own
  // integration PR and turn every real alarm into a reassuring note.
  if (pr.baseRefName && pr.baseRefName !== epic) {
    const live = gh(['pr', 'list', '--head', pr.baseRefName, ...repoArg(repo), '--state', 'open', '--json', 'number'], { tolerate: true });
    if (typeof live === 'string') {
      let rows = null;
      try { const parsed = JSON.parse(live); if (Array.isArray(parsed)) rows = parsed; } catch { /* not an answer */ }
      if (rows && rows.length) {
        return {
          ok: null, epic, in_transit: rows.map((r) => r.number),
          why: `the squash landed on ${pr.baseRefName}, whose own PR ${rows.map((r) => `#${r.number}`).join(', ')} is still open — ` +
            `${epic} receives this work when that PR lands`,
        };
      }
    }
  }
  return {
    ok: false, epic, checked, unreachable,
    why: `${unreachable.length} declared path(s) are NOT in ${epic} after this merge` +
      (pr.baseRefName && pr.baseRefName !== epic
        ? ` — the squash landed on ${pr.baseRefName}, which has no open PR carrying it onward`
        : ''),
  };
}

// The vocabulary is check-state.cjs's, not this file's: the local list named
// FAILURE/ERROR/CANCELLED/TIMED_OUT and PENDING/QUEUED/IN_PROGRESS/EXPECTED, so
// every other state gh reports — ACTION_REQUIRED and STARTUP_FAILURE among them —
// fell through both filters and the gate below read `0 failing, 0 pending` and
// MERGED. The returned shape is unchanged; only who decides is.
//
// A `gh` invocation that FAILED (non-zero exit with nothing parseable on
// stdout — an old `gh` rejecting `bucket`, a 503, a rate limit, a missing
// binary) is not the same fact as "this PR genuinely has no checks configured",
// and must not collapse into it: that collapse is what let a startup failure
// read as green above. ANY stdout that parses to an array is authoritative and
// used as-is, EMPTY OR NOT and regardless of exit status — a non-zero exit
// with valid JSON is normal (the docstring above: exit code is data, not an
// error). Only when there is nothing parseable to trust does exit status
// decide: exit 0 with empty output means "no checks"; anything else unreadable
// hands `rows: null` to `classify`, which reports it as the FOURTH state,
// `unavailable`.
//
// It used to hand over a synthetic `[{ bucket: 'unreadable' }]` row to borrow
// `classify`'s fail-closed `pending`. That waited for the right reason and said
// the wrong thing — "1 check(s) still running" about a check nobody ever saw,
// on the guard's own live read — and it kept the fact in two places at once:
// the row here and the flag there. The flag is the fact.
//
// The returned shape stays a TALLY, because that is what every caller in this
// file reads (`checks.failing`, `heldForNoCi(checks)`, `c.pending`); it simply
// carries `unavailable` and the `note` now. state-sync's `ghChecks` returns rows
// instead — same distinction, different side of `classify`.
function ghChecks(pr, repo) {
  const r = runBounded('gh', ['pr', 'checks', String(pr), ...repoArg(repo), '--json', CHECK_FIELDS], {
    timeoutMs: GH_TIMEOUT_MS, ...remoteContext,
  });
  const stdout = (r.stdout || '').trim();
  let rows = null;
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (Array.isArray(parsed)) rows = parsed;
    } catch { /* fall through to the unreadable branch below */ }
  } else if (r.status === 0) {
    rows = []; // gh succeeded and reported nothing — genuinely no checks
  }
  // `null` travels straight through: `classify` is the one place that decides
  // what the shape of the answer means, and it answers `unavailable: true`.
  const c = classify(rows);
  const out = { failing: c.failing, pending: c.pending, total: c.total, none_reported: c.none_reported, unavailable: c.unavailable };
  // The cause, for the duty's why and the merge refusal — derived by the module
  // that owns the provenance order rather than written out here. It was a copy of
  // state-sync's chain, and a rule kept in two places is one the two can differ
  // on: on the exit-0-with-a-non-array-answer cell both said "exited 0", which
  // names nothing at all for whoever reads the refusal.
  if (c.unavailable) out.note = unavailableNote(r);
  return out;
}

const { resolveIntegrationBranch, architectureTarget } = require('./architecture-target.cjs');
const defaultBranchCache = new Map();
function integrationBranchOf(repo) {
  if (defaultBranchCache.has(repo || '')) return defaultBranchCache.get(repo || '');
  const name = resolveIntegrationBranch({ projectRoot: ROOT, repo, config: cfg,
    exec: (_exe, args) => { const result = gh(args, { tolerate: true });
      if (typeof result !== 'string') throw new Error('integration branch unavailable'); return result; } });
  defaultBranchCache.set(repo || '', name);
  return name;
}

// The arch-review verdict is recorded as a `gate_status:` trailer in the PR body
// (it survives a squash merge). state-sync parses it into state[id].gate and the
// head it was rendered against into state[id].head_sha; the merge path re-reads
// BOTH from the LIVE PR below, because merge must not trust a cache.
//
// The parser, the four-state classification and its words are imported from the
// trailer's own module rather than copied: this file and front.cjs must agree on
// whether a verdict counts, or the board offers what the guard refuses.
const { readGate, gateKind, gateConform, gateWhy } = require(path.join(__dirname, 'gate-trailer.cjs'));

function journal(rec, once = false) {
  fs.mkdirSync(GRAPH_DIR, { recursive: true });
  withLock(lockDirFor(ROOT), 'state', () => {
    if (once && fs.existsSync(JOURNAL) && fs.readFileSync(JOURNAL, 'utf8').split('\n').some(line => {
      try {
        const row = JSON.parse(line);
        return row.event === rec.event && row.intent_id === rec.intent_id && !row.error;
      } catch { return false; }
    })) return;
    const append = () => fs.appendFileSync(JOURNAL, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
    if (owner) controller.updateEpic(owner, (_checkpoint, epic) => {
      if (!currentMode(epic) || !epic.membership.includes(rec.ticket)) throw new Error('the Sentinel journal duty was fenced');
      append();
    });
    else append();
  }, { label: 'sentinel journal' });
}

function currentReviewRequest(live, pr = live.number, head = live.headRefOid) {
  let id = reviewRequestIntent(live.repo, pr, head);
  const reconciled = new Set();
  for (;;) {
    const { claim, local } = controller.readEffect(owner, id);
    if (!reviewRequestCanContinue(claim) || claim.operation.base !== live.baseRefName
        || claim.operation.details.base_oid !== live.baseRefOid) return { id, claim, prepared: !claim && local?.status === 'prepared', reconciled };
    reconciled.add(id);
    id = reviewRequestIntent(live.repo, pr, head, id);
  }
}

function reviewRequested(ticket, pr, head) {
  let rows = [];
  try { rows = fs.readFileSync(JOURNAL, 'utf8').split('\n').filter(line => line.includes('review_rerequest')); } catch {}
  return rows.some(line => {
    let row;
    try { row = JSON.parse(line); } catch { return false; }
    return ['review_rerequest', 'review_rerequest_attempt'].includes(row.event) && row.ticket === ticket
      && row.pr === pr && row.head === head;
  });
}

async function rerequestReviewOnce(ticket, pr, head, repo, live) {
  let intentId;
  let predecessor;
  let reconciled = new Set();
  function current() {
    const row = exactPr(live.repo, pr);
    if (row.state !== 'OPEN' || row.headRefOid !== head
        || row.headRefName !== live.headRefName || row.baseRefName !== live.baseRefName
        || row.baseRefOid !== live.baseRefOid) {
      throw new Error('the PR changed before review reconsideration');
    }
    return row;
  }
  function attempts() {
    const rows = fs.existsSync(JOURNAL) ? fs.readFileSync(JOURNAL, 'utf8').trimEnd().split('\n').filter(Boolean) : [];
    return rows.map(line => JSON.parse(line)).filter(row => ['review_rerequest', 'review_rerequest_attempt'].includes(row.event)
      && row.ticket === ticket && row.pr === pr && row.head === head);
  }
  const recordRequest = (reviewers, error) => journal({ event: 'review_rerequest', ticket, pr, head, reviewers,
    ...(owner ? { intent_id: intentId } : {}), ...(error ? { error } : {}) }, Boolean(owner));
  let linked = false;
  if (owner) {
    current();
    if (upgradedLegacy) effectAuthority(live, ticket);
    const { id, claim: existing, reconciled: prior } = currentReviewRequest(live, pr, head);
    intentId = id;
    reconciled = prior;
    predecessor = [...prior].at(-1);
    if (existing && (existing.operation.base !== live.baseRefName
        || existing.operation.details.base_oid && existing.operation.details.base_oid !== live.baseRefOid)) {
      return { error: 'the existing review request names another PR base' };
    }
    if (existing?.status === 'settled') {
      const { disposition, evidence } = existing.settlement;
      if (disposition === 'applied' && Array.isArray(evidence.reviewers) && evidence.reviewers.length) {
        recordRequest(evidence.reviewers);
        return { already: true, confirmed: true };
      }
      return { error: 'the prior review request has no verified remote result' };
    }
    linked = existing?.status === 'linked';
    if (linked && existing.epoch !== owner.epoch) return { error: 'the review request requires epic restart reconciliation' };
    if (linked && controller.readEffect(owner, intentId).local?.status === 'prepared') {
      controller.linkEffect(owner, intentId);
    }
    if (!linked && attempts().some(row => !reconciled.has(row.intent_id))) {
      return { error: 'an earlier review request has no protected receipt' };
    }
    if (!linked && !effectAttempt(intentId, effectTarget(live, ticket), {
      action: 'review-rerequest', head, base: live.baseRefName,
      details: { ticket, base_oid: live.baseRefOid, ...(predecessor && { retry_of: predecessor }) },
    }, () => Boolean(current()))) return { error: 'the review request reservation changed' };
  } else assertLegacyPr(live, tickets[ticket]?.branch);
  const reserved = withLock(lockDirFor(ROOT), 'state', () => {
    const prior = attempts().filter(row => !reconciled.has(row.intent_id));
    if (prior.length) return linked ? null
      : { already: true, confirmed: prior.some(row => row.event === 'review_rerequest' && !row.error) };
    const write = () => fs.appendFileSync(JOURNAL, JSON.stringify({
      ts: new Date().toISOString(), event: 'review_rerequest_attempt', ticket, pr, head, ...(owner ? { intent_id: intentId } : {}),
    }) + '\n');
    if (owner) controller.updateEpic(owner, (_checkpoint, epic) => {
      if (!currentMode(epic) || !epic.membership.includes(ticket)) throw new Error('the review journal duty was fenced');
      write();
    });
    else write();
    return null;
  }, { label: 'sentinel review rerequest' });
  if (reserved) return reserved;
  const args = [path.join(__dirname, 'reviewers.cjs'), 'reinit', String(pr), '--force', '--json', ...repoArg(repo || live.repo)];
  if (predecessor) args.push('--graph', GRAPH_DIR, '--effect', intentId);
  const env = { ...gitEnv, ...remoteContext.env, GH_HOST: 'github.com' };
  delete env.GH_REPO;
  let result = null;
  let error = null;
  let output;
  try {
    if (owner) {
      output = await runEffectCommand(process.execPath, args, {
        cwd: ROOT, env, deadline: Date.now() + REVIEWER_TIMEOUT_MS,
        authorize(group) {
          current();
          if (upgradedLegacy) effectAuthority(live, ticket);
          controller.registerSentinelReviewRunner(owner, intentId, group);
        },
      });
    } else {
      const call = runBounded('node', args, { cwd: ROOT, env, timeoutMs: REVIEWER_TIMEOUT_MS });
      if (call.status !== 0) error = diagnostic(call);
      else output = call.stdout;
    }
  } catch (failure) {
    error = failure.stderr?.trim() || failure.message;
  }
  if (!error) try { result = JSON.parse(output); } catch { error = 'reinit returned unreadable JSON'; }
  const reviewers = result
    ? [result.coderabbit?.requested && 'coderabbitai', result.copilot?.requested && 'copilot'].filter(Boolean)
    : [];
  if (!error && (result?.pending || !reviewers.length)) error = 'reinit did not confirm the requested reviewers';
  if (owner && !error) {
    current();
    settleObservedEffect(intentId, { repo: live.repo, pr, head, reviewers });
  }
  if (!owner || !error) recordRequest(reviewers, error);
  return error ? { error } : { reviewers, confirmed: true };
}

// ── duty: who owns each open PR right now ───────────────────────────────────
// The `--parked` flag alone is not the parked set. The front also parks on the
// durable records (escalations, drift verdicts), and the guard runs CONCURRENTLY
// with the main loop off the same state — so reading a narrower set here means
// the guard keeps dispatching review-fix at exactly the PRs the front has set
// aside. The two must agree on what is parked or the concurrency is a race with
// a human in it.
// The park RECORDS, not the flat {ticket: reason} view: PARKED_WHY's sentence is
// chosen by the park's KIND, and the flat view keeps the kind only as a prefix on
// a reason a human typed — which a human can type by hand.
const { activeParks, escalationWhy } = require(path.join(__dirname, 'escalation-record.cjs'));
const { activeDrift } = require(path.join(__dirname, 'drift-record.cjs'));
const ESCALATED = activeParks(ROOT);
const DRIFTED = activeDrift(ROOT);
const PARKED = new Set([...listFlag('parked'), ...(epicView ? epicView.front.parked.blocked
  : [...Object.keys(ESCALATED), ...Object.keys(DRIFTED)])]);
// A recorded park carries a reason; the flag does not. Report the reason where
// there is one — "parked" alone is what sent the last run looking through the
// journal by hand.
const PARKED_WHY = {};
// The escalation wording is the store's, not the guard's — see escalationWhy.
// This site used to compose its own parenthetical, and once a second kind
// existed it described a plan defect with the older kind's lifting rule, in a
// sentence the board rendered differently again. Two texts for one fact is what
// let them drift; the guard and the board now quote the same one, off the same
// record.
for (const [id, park] of Object.entries(ESCALATED)) PARKED_WHY[id] = escalationWhy(id, park);
for (const [id, r] of Object.entries(DRIFTED)) PARKED_WHY[id] = `drifted — ${r} (re-plan it; the park lifts when the plan changes)`;
const SCOPE = new Set(listFlag('scope').map(id => epicBinding ? normalizeTicketId(id, epicBinding.phase) : id));
const OWNED = new Set(epicView?.authorizedIds);
const selected = id => (!epicView || OWNED.has(id)) && (!SCOPE.size || SCOPE.has(id));

// Everything `reviewers.cjs unresolved` knows about one PR, or nulls where it
// could not be read. Cached: the duty pass and a later merge check ask about the
// same PRs, and the GraphQL call is the expensive part of both.
//
// It carries THREE facts now, and that is why it is one call and not two: the
// thread count, the review decision, and the PR's merge state (`mergeStateStatus`
// plus the base/head names), which reviewers.cjs reads off the same `gh pr view`
// it already makes for the decision. `duty` runs on every babysit round, so a
// second per-PR query here would be paid on every tick of the conveyor.
//
// An unreadable answer stays ALL NULL rather than collapsing into a benign one:
// "no threads", "no verdict" and "the base is fine" are three claims, and none of
// them is what a failed call proves.
const settlementCache = new Map();
function reviewHistoryKey(pr, repo) { return `${repo || ''}#${pr}`; }
function readReviewHistory(pr, repo) {
  try {
    const value = JSON.parse(fs.readFileSync(REVIEW_HISTORY, 'utf8'));
    if (!value || value.schema_version !== 'shipyard.review-observations.v1'
        || !value.observations || typeof value.observations !== 'object'
        || Array.isArray(value.observations)) return null;
    const rows = Array.isArray(value.observations[reviewHistoryKey(pr, repo)])
      ? value.observations[reviewHistoryKey(pr, repo)] : [];
    return rows.filter((row) => row && Array.isArray(row.signatures) && row.coverage);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    return null;
  }
}
function saveReviewObservation(pr, repo, snapshot) {
  if (!snapshot || !Array.isArray(snapshot.signatures) || !snapshot.coverage) return;
  withLock(lockDirFor(ROOT), 'review-observations', () => {
    let store = { schema_version: 'shipyard.review-observations.v1', observations: {} };
    try {
      const value = JSON.parse(fs.readFileSync(REVIEW_HISTORY, 'utf8'));
      if (!value || value.schema_version !== store.schema_version
          || !value.observations || typeof value.observations !== 'object'
          || Array.isArray(value.observations)) {
        throw new Error('review observation history has an unknown schema');
      }
      store = value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const key = reviewHistoryKey(pr, repo);
    const rows = Array.isArray(store.observations[key]) ? store.observations[key] : [];
    const current = {
      schema_version: reviewSignatures.SCHEMA_VERSION,
      signatures: [...snapshot.signatures],
      coverage: { ...snapshot.coverage },
      digest: snapshot.digest || null,
      observed_at: new Date().toISOString(),
    };
    if (!rows.some((row) => row && row.digest === current.digest
        && JSON.stringify(row.coverage) === JSON.stringify(current.coverage))) {
      store.observations[key] = [...rows, current].slice(-12);
      writeAtomic(REVIEW_HISTORY, `${JSON.stringify(store, null, 2)}\n`);
    }
  }, { label: 'review-observations' });
}
function settlement(pr, repo) {
  const key = `${repo || ''}#${pr}`;
  if (settlementCache.has(key)) return settlementCache.get(key);
  const out = runBounded('node', [path.join(__dirname, 'reviewers.cjs'), 'unresolved', String(pr), ...repoArg(repo)], {
    ...remoteContext,
    timeoutMs: REVIEWER_TIMEOUT_MS,
  });
  let v = {
    unresolved: null, review_decision: null, merge_state: null, base: null, head: null,
    review_signatures: null, review_coverage: null, review_progress: null,
  };
  if (out.status === 0) {
    try {
      const j = JSON.parse(out.stdout);
      const currentSnapshot = j.review_snapshot && typeof j.review_snapshot === 'object'
        ? j.review_snapshot : null;
      const priorHistory = readReviewHistory(pr, repo);
      const firstProgress = currentSnapshot ? reviewSignatures.progress([], currentSnapshot) : null;
      const reviewProgress = currentSnapshot
        ? (priorHistory === null
          ? {
            ...firstProgress,
            state: reviewSignatures.UNKNOWN,
            progress: false,
            evidence: { ...firstProgress.evidence, history_unavailable: true },
          }
          : reviewSignatures.progress(priorHistory, currentSnapshot))
        : (j.review_progress || null);
      v = {
        unresolved: typeof j.unresolved_count === 'number' ? j.unresolved_count : null,
        review_decision: j.review_decision || null,
        merge_state: j.merge_state || null,
        base: j.base || null,
        head: j.head || null,
        review_signatures: Array.isArray(j.review_signatures) ? j.review_signatures : null,
        review_coverage: j.review_coverage || null,
        review_progress: reviewProgress,
        review_fresh: j.review_fresh,
        stale_bot_only: j.stale_bot_only,
        bot_changes_only: j.bot_changes_only === true,
        head_sha: j.head_sha || null,
      };
      if (!epicBinding && !requiresEpicBinding(GRAPH_DIR, { includeWorktrees: true })
          && priorHistory !== null && cmd !== 'act') saveReviewObservation(pr, repo, currentSnapshot);
    } catch { /* keep the all-null answer */ }
  }
  settlementCache.set(key, v);
  return v;
}

// @invariant: only a PR into the integration branch pays the compare; an unreadable one is unknown, never behind.
function baseCheck(s, repo, strict) {
  const st = settlement(s.pr, repo);
  if (st.merge_state === 'DIRTY' || st.merge_state === 'BEHIND') {
    return { moved: baseMoved({ merge_state: st.merge_state }), known: true };
  }
  const base = st.base || s.pr_base || s.base || null;
  const head = st.head || s.branch || null;
  if (!strict || !st.merge_state || !base || !head) return { moved: null, known: false };
  const behind = behindBy(base, head, repo);
  if (behind === null) return { moved: null, known: false };
  return { moved: baseMoved({ merge_state: st.merge_state, behind_by: behind }), known: true };
}

// How many unmerged tickets this one is stacked on. 0 = its PR targets the epic
// (a root); 1 = its base is a parent branch still open; and so on. The graph
// already carries `primary_parent`; nothing used it to decide what to work on.
function stackDepth(id, seen = new Set()) {
  const parent = (tickets[id] || {}).primary_parent;
  if (!parent || seen.has(id)) return 0;
  seen.add(id);
  const ps = state[parent] || {};
  if (ps.status === 'merged') return stackDepth(parent, seen); // landed: no longer above us
  return 1 + stackDepth(parent, seen);
}

let defaultRepo;
function repositorySlug(repo) {
  if (!repo && !defaultRepo) {
    const raw = gh(['repo', 'view', '--json', 'owner,name'], { tolerate: true });
    const value = typeof raw === 'string' ? JSON.parse(raw) : null;
    defaultRepo = `${value?.owner?.login}/${value?.name}`;
  }
  const slug = repo || defaultRepo;
  if (!REPO_SLUG.test(slug) || slug === 'undefined/undefined') throw new Error('the live PR repository is unknown');
  return slug.toLowerCase();
}

function remoteJson(repo, endpoint, flags = []) {
  const out = gh(['api', `${apiBase(repo)}/${endpoint}`, '--hostname', 'github.com', ...flags], { tolerate: true });
  if (typeof out !== 'string') throw new Error(`live PR or ref evidence unavailable (${out.error})`);
  return JSON.parse(out);
}

function prObservation(row, repo) {
  if (!row || !Number.isSafeInteger(row.number) || row.number < 1
      || !sameRepo(row.base?.repo?.full_name, repo) || !sameRepo(row.head?.repo?.full_name, repo)
      || !validOid(row.head?.sha) || !validBranch(row.head.ref) || !validBranch(row.base.ref)
      || !['open', 'closed'].includes(row.state)) throw new Error('live PR repository, head or base identity is unverified');
  return { number: row.number, repo, headRefName: row.head.ref, headRefOid: row.head.sha,
    baseRefName: row.base.ref, baseRefOid: row.base.sha, title: row.title, body: row.body, state: row.state === 'open' ? 'OPEN' : row.merged === true ? 'MERGED' : 'CLOSED',
    mergeCommit: row.merged === true ? { oid: row.merge_commit_sha } : null };
}

function validBranch(branch) {
  return typeof branch === 'string' && /^[a-zA-Z0-9._/-]+$/.test(branch)
    && !branch.startsWith('-') && !branch.includes('..')
    && branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));
}

function exactPr(repo, number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('the PR number is unknown');
  const pr = prObservation(remoteJson(repo, `pulls/${number}`), repo);
  if (pr.number !== number) throw new Error('live PR number differs from the requested identity');
  return pr;
}

function listPrs(repo, query) {
  const pages = remoteJson(repo, `pulls?${query}&per_page=100`, ['--paginate', '--slurp']);
  if (!Array.isArray(pages) || !pages.length || pages.some(page => !Array.isArray(page)
      || page.some(row => !Number.isSafeInteger(row?.number) || row.number < 1
        || typeof row.head?.ref !== 'string' || !row.head.ref || typeof row.base?.ref !== 'string' || !row.base.ref
        || !['open', 'closed'].includes(row.state)
        || !sameRepo(row.base?.repo?.full_name, repo)))) throw new Error('live PR discovery is incomplete');
  return pages.flat();
}

function positivePr(id, pr, headPrs, previous = state[id]) {
  const ticket = tickets[id];
  const match = matchPositiveTicketPr({ id, ticket, repo: ticket.repo || null, repository: pr.repo,
    headPrs: headPrs.filter(row => row.headRefName === ticket.branch), numberPrs: [pr],
    recorded: ledger[id], previous });
  return match?.pr.number === pr.number && match.pr.headRefName === pr.headRefName
    && match.pr.headRefOid === pr.headRefOid && match.pr.baseRefName === pr.baseRefName && match.pr.state === pr.state;
}

function knownPr(id, repo) {
  const row = state[id];
  const ticket = tickets[id];
  const number = row?.pr ?? ledger[id]?.number;
  const pr = exactPr(repo, number);
  const head = encodeURIComponent(`${repo.split('/')[0]}:${ticket.branch}`);
  const matches = listPrs(repo, `state=all&head=${head}`).filter(candidate => candidate.head.ref === ticket.branch);
  if (matches.some(candidate => candidate.state === 'open' && candidate.number !== number)) {
    throw new Error(`${id} also has an open canonical PR; sync its identity again`);
  }
  const headPrs = matches.filter(candidate => candidate.number === number).map(candidate => ({
    ...prObservation(candidate, repo), state: candidate.state === 'closed' && pr.state === 'MERGED' ? 'MERGED' : candidate.state.toUpperCase(),
    mergeCommit: pr.mergeCommit,
  }));
  if (!positivePr(id, pr, headPrs)) throw new Error(`${id} has no positive canonical or historical PR identity`);
  return pr;
}

function effectTarget(pr, id, destination) {
  return bindRemotePrTarget({ repo: pr.repo, number: pr.number, branch: pr.headRefName,
    ...(id ? { ticket: id, canonicalBranch: tickets[id].branch } : {}),
    ...(upgradedLegacy ? { relatedBranches: [pr.baseRefName, destination].filter(Boolean) } : {}) });
}

function currentMode(epic) {
  return epic.mode === 'active' || upgradedLegacy && epic.mode === 'legacy' && epic.restart?.stage === 'complete';
}

function effectAuthority(pr, id, destination) {
  if (upgradedLegacy) {
    const checkout = localCheckout(pr.repo, id);
    if (!checkout || require('./lock.cjs').gitGuardStatus(checkout).mode !== 'active') {
      throw new Error('the legacy PR requires its upgraded repository guard');
    }
    return controller.assertPrEffectOwner(owner, effectTarget(pr, id, destination));
  }
  return controller.assertTargetOwner(owner, effectTarget(pr, id)).mode === 'active';
}

function assertLegacyPr(pr, canonicalBranch, destination, { includeOutstanding = true } = {}) {
  const target = bindRemotePrTarget({ repo: pr.repo, number: pr.number, branch: pr.headRefName,
    canonicalBranch: canonicalBranch || pr.headRefName, relatedBranches: [pr.baseRefName, destination].filter(Boolean) });
  if (controller.lookupProtectedTarget(target, { includeOutstanding }).status !== 'legacy'
      || includeOutstanding && controller.lookupReviewerTarget({ repo: pr.repo, number: pr.number,
        branch: pr.headRefName, base: pr.baseRefName, title: pr.title, body: pr.body }).status !== 'legacy') {
    throw new Error(`PR #${pr.number} belongs to a protected or unresolved effect; ${recoverWithSentinel()}`);
  }
}

function legacyRetarget() {
  if (epicReference || argv.includes('--epic-binding')) {
    throw new Error(`independent retarget requires fenced reconciliation; ${recoverWithSentinel()}`);
  }
  const number = Number(argv[1]);
  const base = argv[2];
  if (!validBranch(base)) throw new Error('an exact destination branch is required');
  const repo = repositorySlug(valueFlag('repo'));
  const pr = exactPr(repo, number);
  if (pr.state !== 'OPEN') throw new Error('retarget requires a live open PR');
  assertLegacyPr(pr, null, base);
  if (pr.baseRefName !== base) gh(['pr', 'edit', String(number), '--repo', `github.com/${repo}`, '--base', base]);
  const confirmed = exactPr(repo, number);
  if (confirmed.state !== 'OPEN' || confirmed.headRefOid !== pr.headRefOid || confirmed.headRefName !== pr.headRefName
      || confirmed.baseRefName !== base) throw new Error('the legacy retarget requires live reconciliation');
  console.log(`retargeted PR #${number} onto ${base}`);
}

function handoffOf(id) {
  return handoffCheckpoint()[id];
}

function handoffCheckpoint() {
  const epic = controller.readEpic(epicScope);
  if (!currentMode(epic) || epic.owner?.expires_at <= Date.now() || epic.owner?.epoch !== epicBinding.epoch
      || epic.owner.lease_id !== epicBinding.lease_id) throw new Error('the Sentinel epic view was fenced');
  return epic.checkpoint.handoff;
}

function writeHandoff(id, intentId, update) {
  return controller.updateEpic(owner, (cp, epic) => {
    if (!currentMode(epic) || !epic.membership.includes(id)) throw new Error('the ticket is outside the current epic');
    const current = cp.handoff[id];
    if (current && current.intentId !== intentId) throw new Error('the merge handoff belongs to a different PR identity');
    cp.handoff[id] = update(current);
  }).checkpoint.handoff[id];
}

function sameSubject(pr, subject, base) {
  return pr.number === subject.number && pr.headRefName === subject.branch
    && pr.headRefOid === subject.headOid && pr.baseRefName === base;
}

function effectAttempt(id, target, request, confirm) {
  if (upgradedLegacy) controller.assertPrEffectOwner(owner, target);
  let { claim } = controller.readEffect(owner, id);
  if (!claim) {
    ({ claim } = controller.reserveEffect(owner, { ...request, intentId: id, target, resumePrepared: true }));
  }
  const guardedPr = !upgradedLegacy && ['merge', 'retarget'].includes(request.action);
  if (!(claim.status === 'reserved' || guardedPr && guardedPrCanContinue(controller.readEpic(epicScope), claim))
      || !confirm()) return false;
  return controller.linkEffect(owner, id, { resumeReserved: true, guardedPr }).granted;
}

async function submitPrEffect(effect, id, args, current, expected, destination) {
  const env = { ...gitEnv, GH_HOST: 'github.com' };
  delete env.GH_REPO;
  let registered = false;
  const exactSubmission = ({ claim, local }) => claim?.status === 'linked' && local?.status === 'linked'
    && claim.fingerprint === local.fingerprint && claim.submission_epoch === owner.epoch
    && claim.submitter_pid === process.pid && (upgradedLegacy || claim.guarded_pr_start === true);
  try {
    return await runEffectCommand('gh', args, { cwd: ROOT, env, deadline: Date.now() + GH_TIMEOUT_MS, authorize(group) {
      const live = current();
      if (live.state !== 'OPEN' || !sameSubject(live, expected, expected.base)
          || expected.baseOid && live.baseRefOid !== expected.baseOid || !effectAuthority(live, id, destination)) {
        throw new Error('the live head, base or owner changed after reservation');
      }
      if (!exactSubmission(controller.readEffect(owner, effect))) {
        throw new Error('the PR submitter lacks the original reservation');
      }
      controller.updateEpic(owner, (cp, epic) => {
        if (!currentMode(epic) || !epic.membership.includes(id)) throw new Error('the PR effect owner changed');
        cp.recovery.sentinel_actions ??= {};
        if (cp.recovery.sentinel_actions[effect]) throw new Error('the PR effect already has a runner');
        cp.recovery.sentinel_actions[effect] = { group, pid: process.pid, epoch: owner.epoch };
      });
      // @invariant: the worker start latch opens only after this callback returns.
      registered = true;
    } });
  } catch (error) {
    const result = { error: error.code === 'ETIMEDOUT' ? error.message : error.stderr?.trim() || error.message };
    if (registered || upgradedLegacy) return result;
    const pair = controller.readEffect(owner, effect);
    const epic = controller.readEpic(epicScope);
    return exactSubmission(pair) && epic.owner?.epoch === owner.epoch
        && guardedPrUnsubmitted(epic.checkpoint, pair.claim)
      ? { ...result, unsubmitted: true } : result;
  }
}

function settleObservedEffect(id, evidence) {
  if (!id) return;
  const { local, claim } = controller.readEffect(owner, id);
  if (!local && !claim) return;
  if (claim?.status === 'linked' && claim.submitter_pid && claim.submitter_pid !== process.pid
      && processIsPresent(claim.submitter_pid)) {
    throw new Error('the process that submitted the PR effect is still active');
  }
  const runner = controller.readEpic(epicScope).checkpoint.recovery.sentinel_actions?.[id];
  if ([runner?.group, claim?.review_helper_group, claim?.runner?.group].some(group => group && effectProcessPresent(-group))
      || claim?.runner?.pid && effectProcessPresent(claim.runner.pid)) {
    throw new Error('the PR submitter still has live descendants');
  }
  const disposition = claim ? 'applied' : 'not_applied';
  effectEvidence.set(id, { disposition, evidence, owner_quiescent: true });
  try { controller.settleEffect(owner, id); }
  finally { effectEvidence.delete(id); }
}

function processIsPresent(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function stackDestination(id, repo, epic, target) {
  if (target === epic) return null;
  const candidates = Object.entries(tickets).filter(([candidate, row]) =>
    candidate !== id && samePhase(row, tickets[id]) && row.epic === epic && sameRepo(row.repo, tickets[id].repo)
    && [...observedBranchesOf(candidate, row), ledger[candidate]?.head].includes(target));
  if (candidates.length !== 1 || !OWNED.has(candidates[0][0])) throw new Error('the landing target is not an owned stack branch');
  const [ticket] = candidates[0];
  const pr = knownPr(ticket, repo);
  if (pr.state !== 'OPEN' || pr.headRefName !== target || tickets[ticket].human_checkpoint) {
    throw new Error('the stack carrier is unavailable or human-held');
  }
  return { ticket, number: pr.number, branch: pr.headRefName, headOid: pr.headRefOid, base: pr.baseRefName };
}

function landingProof(handoff, pr) {
  const { repository: repo, target } = handoff;
  const landingOid = pr.mergeCommit?.oid;
  if (!validOid(landingOid)) throw new Error('the actual landing commit is unknown');
  const remoteRef = remoteJson(repo, `git/ref/heads/${encodeURIComponent(target)}`);
  const targetOid = remoteRef?.object?.sha;
  if (remoteRef?.ref !== `refs/heads/${target}` || remoteRef.object?.type !== 'commit' || !validOid(targetOid)) {
    throw new Error('the live landing target ref is unknown');
  }
  if (landingOid !== targetOid) {
    const compare = remoteJson(repo, `compare/${landingOid}...${targetOid}`);
    if (compare?.status !== 'ahead' || compare.merge_base_commit?.sha !== landingOid) {
      throw new Error('the actual landing is not proven on the live target');
    }
  }
  const carrier = stackDestination(handoff.parent.ticket, repo, handoff.epic, target);
  if (carrier && carrier.headOid !== targetOid) throw new Error('the open carrier differs from the live target ref');
  return { landingOid, targetOid, targetRef: `refs/remotes/origin/${target}`, carrier };
}

function childInventory(id, handoff) {
  const { repository: repo, parent, target, children } = handoff;
  const rows = listPrs(repo, 'state=open');
  if (new Set(rows.map(row => row.number)).size !== rows.length || rows.some(row => row.state !== 'open')) {
    throw new Error('live child discovery returned inconsistent open PRs');
  }
  const former = new Set([tickets[id].branch, parent.branch]);
  const candidates = new Set(Object.keys(children));
  const branches = new Map();
  for (const [child, row] of Object.entries(tickets)) {
    if (child === id || !sameRepo(row.repo, tickets[id].repo)) continue;
    if (row.primary_parent === id || former.has(state[child]?.pr_base)) candidates.add(child);
    const observed = state[child];
    const aliases = new Set([row.branch, children[child]?.branch, ledger[child]?.head,
      verifiesPrBinding(observed, child, repo) ? observed.pr_binding.branch : null].filter(Boolean));
    for (const branch of aliases) {
      if (!branches.has(branch)) branches.set(branch, []);
      branches.get(branch).push(child);
    }
  }
  for (const row of rows) {
    if (!former.has(row.base.ref)) continue;
    const owners = branches.get(row.head.ref);
    if (owners?.length !== 1) throw new Error(`PR #${row.number} on the former base has no unique graph identity`);
    candidates.add(owners[0]);
  }
  const inventory = {};
  for (const child of [...candidates].sort()) {
    const row = tickets[child];
    const prior = children[child];
    const matches = rows.filter(pr => branches.get(pr.head.ref)?.includes(child));
    if (matches.length > 1 || matches.some(pr => branches.get(pr.head.ref).length !== 1)) {
      throw new Error(`${child} has ambiguous live child PR discovery`);
    }
    if (!matches.length) {
      if (prior?.number || state[child]?.status === 'pr-open') throw new Error(`${child} is missing from live child discovery`);
      if (row && OWNED.has(child) && samePhase(row, tickets[id]) && row.epic === handoff.epic && row.primary_parent === id) {
        inventory[child] = { status: 'absent' };
      }
      continue;
    }
    if (!row || !selected(child) || !samePhase(row, tickets[id]) || row.epic !== handoff.epic) {
      throw new Error(`${child} is outside the approved child retarget scope`);
    }
    const listed = prObservation(matches[0], repo);
    const live = exactPr(repo, listed.number);
    if (live.state !== 'OPEN' || live.headRefName !== listed.headRefName || live.headRefOid !== listed.headRefOid
        || live.baseRefName !== listed.baseRefName || !positivePr(child, live, [listed])
        || state[child]?.status === 'pr-open' && state[child].pr !== live.number
        || prior?.number && (prior.number !== live.number || prior.branch !== live.headRefName || prior.headOid !== live.headRefOid)) {
      throw new Error(`${child} has a different or unverified live PR identity`);
    }
    if (!former.has(live.baseRefName) && live.baseRefName !== target) throw new Error(`${child} has an unknown live base`);
    const formerBase = prior?.formerBase || (live.baseRefName === target ? parent.branch : live.baseRefName);
    if (live.baseRefName !== target && live.baseRefName !== formerBase) throw new Error(`${child} has a different former base`);
    inventory[child] = { number: live.number, branch: live.headRefName, headOid: live.headRefOid, formerBase,
      ...(upgradedLegacy && live.baseRefName === formerBase ? { formerBaseOid: live.baseRefOid } : {}),
      intentId: prior?.intentId || `retarget-${digest([handoff.intentId, child, live.number, live.headRefOid, formerBase])}`,
      status: prior?.status === 'absent' || !prior ? 'pending' : prior.status, observedBase: live.baseRefName };
  }
  return inventory;
}

async function verifyChild(id, child, handoff, res) {
  const { repository: repo, target } = handoff;
  const entry = handoff.children[child];
  if (entry.status === 'absent') return;
  let live = exactPr(repo, entry.number);
  if (live.state !== 'OPEN' || !sameSubject(live, entry, live.baseRefName)
      || (live.baseRefName !== target && live.baseRefName !== entry.formerBase)) {
    throw new Error(`${child} changed before child retargeting`);
  }
  if (live.baseRefName !== target) {
    if (entry.status === 'verified') throw new Error(`${child} moved after its child retarget was verified`);
    if (upgradedLegacy) effectAuthority(live, child, target);
    const formerBaseOid = entry.formerBaseOid || live.baseRefOid;
    const grant = effectAttempt(entry.intentId, effectTarget(live, child, target), {
      action: 'retarget', head: live.headRefOid, base: entry.formerBase,
      details: { ticket: child, parentIntentId: handoff.intentId, destination: target,
        ...(upgradedLegacy ? { base_oid: formerBaseOid } : {}) },
    }, () => {
      const current = exactPr(repo, entry.number);
      if (current.state === 'OPEN' && sameSubject(current, entry, target)) return false;
      if (current.state !== 'OPEN' || !sameSubject(current, entry, entry.formerBase)
          || upgradedLegacy && current.baseRefOid !== formerBaseOid) {
        throw new Error(`${child} changed before its reserved retarget`);
      }
      return true;
    });
    if (grant) {
      const args = ['pr', 'edit', String(entry.number), '--repo', `github.com/${repo}`, '--base', target];
      const edit = await submitPrEffect(entry.intentId, child, args, () => exactPr(repo, entry.number),
        { ...entry, base: entry.formerBase, ...(upgradedLegacy ? { baseOid: formerBaseOid } : {}) }, target);
      if (!edit.unsubmitted) writeHandoff(id, handoff.intentId, current => {
        const row = current.children[child];
        if (row.status !== 'verified') row.status = typeof edit === 'string' ? 'submitted' : 'uncertain';
        return current;
      });
    }
    live = exactPr(repo, entry.number);
    if (live.state !== 'OPEN' || !sameSubject(live, entry, target)) {
      throw new Error(`${child} is awaiting live confirmation of its retarget effect`);
    }
    if (grant) res.retargeted.push({ ticket: child, pr: live.number, base: target, ok: true, from: 'live' });
  }
  if (upgradedLegacy) effectAuthority(live, child, target);
  settleObservedEffect(entry.intentId, { repo, number: live.number, head: live.headRefOid, base: live.baseRefName });
  writeHandoff(id, handoff.intentId, current => {
    current.children[child] = { ...current.children[child], status: 'verified', observedBase: target };
    return current;
  });
}

function mergeIdentity(id, pr, repo, target) {
  const epic = tickets[id].epic;
  if (!validBranch(epic) || !validBranch(target) || !sameRepo(pr.repo, repo)
      || pr.baseRefName !== target || !validOid(pr.headRefOid) || target === integrationBranchOf(repo)) {
    throw new Error('live PR head, repository or approved stack target differs from the merge handoff');
  }
  if (pr.state === 'OPEN') stackDestination(id, repo, epic, target);
  const parent = { ticket: id, number: pr.number, branch: pr.headRefName, headOid: pr.headRefOid };
  const intentId = `merge-${digest([repo, epic, parent, target])}`;
  return { intentId, repository: repo, epic, parent, target, epoch: epicBinding.epoch, status: 'pending', children: {},
    ...(upgradedLegacy ? { sourceBaseOid: pr.baseRefOid } : {}) };
}

async function finishHandoff(id, handoff, pr, res) {
  const { intentId, repository: repo, parent, target } = handoff;
  if (!sameRepo(pr.repo, repo) || !sameSubject(pr, parent, target)) throw new Error('live PR differs from the durable merge intent');
  if (pr.state !== 'MERGED') {
    const { claim } = controller.readEffect(owner, intentId);
    if (claim?.status === 'linked' && handoff.status === 'pending'
        && !guardedPrUnsubmitted(controller.readEpic(epicScope).checkpoint, claim)) {
      writeHandoff(id, intentId, current => current.status === 'pending'
        ? { ...current, status: 'uncertain', submission: 'unacknowledged' } : current);
    }
    throw new Error(pr.state === 'OPEN' ? 'merge handoff is pending authoritative landing evidence' : 'the bound PR has no merged outcome');
  }
  const proof = landingProof(handoff, pr);
  if ((handoff.landingOid && handoff.landingOid !== proof.landingOid)
      || (state[id]?.merge_sha && state[id].merge_sha !== proof.landingOid)) {
    throw new Error('the actual landing differs from the recorded merge commit');
  }
  const { claim } = controller.readEffect(owner, intentId);
  const outcome = claim?.status === 'linked' ? 'reconciled' : 'external';
  handoff = writeHandoff(id, intentId, current => ({ ...current, ...proof, outcome: current.outcome || outcome }));
  settleObservedEffect(intentId, { repo, ...parent, target, landingOid: proof.landingOid, targetOid: proof.targetOid });
  const inventory = childInventory(id, handoff);
  handoff = writeHandoff(id, intentId, current => {
    for (const [child, entry] of Object.entries(inventory)) {
      const prior = current.children[child];
      if (!prior || prior.status === 'absent') current.children[child] = entry;
    }
    return current;
  });
  for (const child of Object.keys(handoff.children)) await verifyChild(id, child, handoff, res);
  handoff = handoffOf(id);
  if (handoff.preauthorized) res.preauthorized = true;
  if (handoff.checkpoint) res.checkpoint = handoff.checkpoint;
  const children = childInventory(id, handoff);
  if (Object.entries(children).some(([child, row]) => row.status !== 'absent'
      && (handoff.children[child]?.status !== 'verified' || row.observedBase !== target))) {
    throw new Error('the live child inventory changed during reconciliation');
  }
  const finalPr = exactPr(repo, parent.number);
  if (finalPr.state !== 'MERGED' || !sameSubject(finalPr, parent, target) || finalPr.mergeCommit?.oid !== proof.landingOid) {
    throw new Error('the merged PR changed during child reconciliation');
  }
  const finalProof = landingProof(handoff, finalPr);
  const reachability = await recordLanding(id, finalPr, repo, res, { ...handoff, ...finalProof });
  writeHandoff(id, intentId, current => {
    if (Object.values(current.children).some(child => !['verified', 'absent'].includes(child.status))) {
      throw new Error('child base evidence is incomplete');
    }
    const childBases = Object.fromEntries(Object.entries(current.children).map(([child]) => [child, target]));
    return { ...current, ...finalProof, childBases, reachability, status: 'verified' };
  });
  const verified = controller.readMergeHandoff(owner, id, undefined, { publication: upgradedLegacy });
  if (!verified) throw new Error('the finished handoff does not have matching authority and child proofs');
  res.cascade = await repairChildren(id, verified);
  res.merged = true;
  res.merged_head = parent.headOid;
  res.landing_oid = proof.landingOid;
  res.handoff = verified;
  return res;
}

// The graph owns a deterministic branch slug; state-sync owns the branch GitHub
// actually reported. A long ticket title can make those differ, and the latter
// is the only name a live PR can target. Keep both identities, but only for the
// same graph ticket — an observed branch is evidence of drift, not a new way to
// enter another phase's stack.
function observedBranchesOf(id, ticket) {
  const observed = state[id] && state[id].pr_branch;
  return [...new Set([ticket && ticket.branch, observed]
    .filter((branch) => typeof branch === 'string' && branch.trim())
    .map((branch) => branch.trim()))];
}

// The two parent rules, bound to this process's graph. Neither rule is this
// file's any more — one predicate, two callers — so the duty chain, the merge
// gate and the board cannot disagree about which children are landable or which
// are still waiting. `checkpointParentOf` is front.cjs's; `parentIsMoving` is
// parent-moving.cjs's, including its checkpoint exception (a child is deferred
// while its parent PR is still being DRIVEN, but never behind a parent that is
// waiting on a PERSON, or the whole subtree freezes for as long as the human
// takes) and its PARKED clause, which is why the binding sits here rather than
// beside the import.
const checkpointParentOf = (id) => checkpointParentIn(id, tickets, state);
const parentIsMoving = (id) => parentIsMovingIn(id, { tickets, state, parked: PARKED });
// The third shared predicate, bound to THIS process's config: a PR with no
// reported checks is not one the guard may walk towards landing. Same function
// as the board's, so `merge` and the `merge` bucket cannot disagree.
const heldForNoCi = (checks) => noCiHold(checks, { autoMerge: AUTO_MERGE, mergeWithoutCi: cfg.merge_without_ci });
// The fourth and fifth shared predicates, bound the same way: a base inside the
// stack whose own ticket has already MERGED is a LIMB, not the stack (PR #52's
// shape), and the sentence that says so with its remedy. Both are
// parent-moving.cjs's — that module owns "what is this ticket's parent doing to
// its base", and it owns the reason too: `mergeOne` refuses a limb, and while
// the predicate lived HERE the BOARD never learned the refusal, so `computeFront`
// answered `actionable.merge` for exactly the PR the gate declined every round.
// `base` stays an argument because the two readers do not measure the same one:
// duty and the board ask about the base the board holds, `mergeOne` about
// `pr.baseRefName` from the live view.
const limbBaseOf = (id, base) => limbBaseOfIn(id, base, { tickets, state });
const limbRemedy = (id, base, limbId) => limbRemedyIn(id, base, limbId, { tickets, state });
const diamondHold = (id) => diamondHoldIn(id, { tickets, state });

function baseMergeDuty(item, moved, base) {
  item.action = 'base-merge';
  if (moved.behind !== null) item.behind_by = moved.behind;
  item.why = baseMergeWhy(moved, base);
}

function codexCiBase(ticket, s, base, repo, handoffs) {
  const { ciRefreshMatchesGraph } = require('./ticket-base.cjs');
  const oid = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
  const view = gh(['pr', 'view', String(s.pr), ...repoArg(repo), '--json',
    'number,state,headRefName,headRefOid,baseRefName,baseRefOid,mergeStateStatus,isCrossRepository'], { tolerate: true });
  let live;
  try { live = JSON.parse(view); } catch { return null; }
  if (!live || live.number !== s.pr || live.state !== 'OPEN' || live.isCrossRepository !== false
      || !base || live.baseRefName !== base || !s.branch || live.headRefName !== s.branch
      || !oid.test(live.headRefOid || '') || !oid.test(live.baseRefOid || '')
      || (s.head_sha && s.head_sha !== live.headRefOid)) return null;
  const mergeState = live.mergeStateStatus;
  const moved = baseMoved({ merge_state: mergeState });
  const pin = { pr: live.number, base: live.baseRefName, head: live.headRefOid, base_head: live.baseRefOid };
  if (!ciRefreshMatchesGraph(ticket, base, tickets, state, () => {
    const slug = repositorySlug(repo);
    return {
      graphDir: GRAPH_DIR,
      authority: { graphDir: GRAPH_DIR, ticket, repo: slug,
        ...(epicView && { confirmLanding: (id, landing) => handoffs[id]?.status === 'verified'
          && handoffs[id].landingOid === landing.merge && handoffs[id].target === landing.into }) },
      git: {
        resolveRef: ref => ref === `refs/remotes/origin/${base}` ? pin.base_head : null,
        readLanding: number => {
          const pr = exactPr(slug, number);
          if (pr.state !== 'MERGED') return null;
          return { branch: pr.headRefName, into: pr.baseRefName, merge: pr.mergeCommit?.oid, head: pr.headRefOid };
        },
        isAncestor: (ancestor, descendant) => {
          if (ancestor === descendant) return true;
          const compare = remoteJson(slug, `compare/${ancestor}...${descendant}`);
          return compare?.status === 'ahead' && compare.merge_base_commit?.sha === ancestor;
        },
      },
    };
  })) return null;
  if (moved) return { moved, pin };
  const behind = behindBy(pin.base_head, pin.head, repo);
  if (!Number.isSafeInteger(behind) || behind < 0) return null;
  return { moved: baseMoved({ merge_state: mergeState, behind_by: behind }), pin };
}

function dutyItems(handoffs = epicView ? handoffCheckpoint() : {}) {
  const items = [];
  for (const [id, s] of Object.entries(state)) {
      if (!selected(id)) continue;
    if (!epicView && s.pr && tickets[id]?.branch && legacyGraphProtected) {
      try { assertLegacyPr(knownPr(id, repositorySlug(tickets[id].repo || s.pr_binding?.repo)), tickets[id].branch); }
      catch { continue; }
    }
    if (handoffs[id]?.status === 'verified') continue;
    if (epicView && (handoffs[id] || s.status === 'merged' && s.pr)) {
      items.push({ ticket: id, pr: handoffs[id]?.parent.number ?? s.pr, repo: s.repo || null,
        depth: stackDepth(id), action: 'merge', why: 'reconcile the merge handoff with GitHub' });
      continue;
    }
    if (s.status !== 'pr-open') continue;
    const t = tickets[id] || {};
    const c = s.checks || {};
    const base = s.pr_base || s.base || null;
    const item = {
      ticket: id,
      pr: s.pr,
      repo: s.repo || null,
      branch: s.branch,
      base,
      epic: s.epic || null,
      worktree_hint: id,
      depth: stackDepth(id),
      action: 'none',
      why: '',
    };

    item.architecture = architectureTarget({ base, integrationBranch: s.integration_branch || (!s.repo && cfg.gsd.base_branch),
      epic: s.epic || t.epic, ticketBranches: Object.values(tickets).filter(row => (row.repo || null) === (s.repo || null)).map(row => row.branch) });
    const architectureReady = !item.architecture.required || (s.authenticated_architecture?.authenticated === true
      && s.authenticated_architecture.pr === s.pr && s.authenticated_architecture.head === s.head_sha
      && s.authenticated_architecture.base_commit === s.pr_base_sha && s.authenticated_architecture.base === base
      && s.authenticated_architecture.verdict === 'conform');
    item.depth = stackDepth(id);

    if (PARKED.has(id)) {
      item.action = 'parked';
      item.why = PARKED_WHY[id]
        || 'parked by this run (escalation or attempts exhausted) — a human unparks it';
    } else if (parentIsMoving(id)) {
      // Drive the PARENT first. Anything done here is provisional: when the
      // parent lands, this branch's base moves, CI re-runs against different
      // code and reviewers re-read a changed diff — so a green reached now is a
      // green that has to be reached again. Ordering the stack is not tidiness,
      // it is the difference between paying for CI once and paying twice.
      item.action = 'wait-parent';
      item.why = `stacked on ${tickets[id].primary_parent}, whose PR is still open — driving this one to green now buys a green that the base move will undo`;
    } else if ((c.failing || 0) > 0) {
      // @invariant: a Codex CI repair requires the current base to be incorporated.
      const currentBase = runtime === 'codex' ? codexCiBase(id, s, base, s.repo || null, handoffs) : null;
      if (runtime === 'codex' && !currentBase) {
        item.base_check = 'unknown';
        item.action = 'wait-ci';
        item.why = 'the live PR head or base differs or could not be verified; resync before selecting a repair';
      } else if (currentBase?.moved) {
        item.base_check = 'stale';
        item.action = 'base-merge';
        if (currentBase.moved.behind !== null) item.behind_by = currentBase.moved.behind;
        item.base_refresh = currentBase.pin;
        item.why = 'the live PR base needs an update; use the pinned CI base refresh for this PR';
      } else {
        item.action = 'ci-fix';
        item.why = `${c.failing} failing check(s) — read the failure log, fix in the worktree, push, reinit reviewers`;
      }
    } else {
    // Threads are read here, BEFORE the pending-CI branch, and only when nothing
    // is failing (a red PR is ci-fix's regardless, and the fetch is a GraphQL
    // call we should not spend to learn that).
    //
    // Why threads outrank a running CI: reviewers answer in a minute, CI takes
    // tens of them, and servicing a thread that needs a code change ends in a
    // push that cancels the very run we would have waited for. Waiting first
    // buys two CI cycles where one would do, and the first one validates code
    // nobody intends to keep. The same reasoning already puts `ci-fix` ahead of
    // pending checks; it was simply never applied to review feedback.
    //
    // Unreadable threads do NOT become "no threads": that would silently skip
    // review servicing on an API hiccup and walk into the merge gate's refusal
    // later. They fall through to the normal ordering, and the merge gate still
    // refuses to merge blind.
    const reviewState = settlement(s.pr, s.repo || null);
    const unresolved = reviewState.unresolved;
    item.review_signatures = reviewState.review_signatures;
    item.review_coverage = reviewState.review_coverage;
    item.review_progress = reviewState.review_progress;
    // …and the base, read from the same call plus one compare. Recorded on the
    // item whatever the answer is, so a reader can tell "the base was checked and
    // is fine" from "nobody could check it" — the two used to look identical, and
    // one of them is the state the merge gate refuses.
    const bc = baseCheck(s, s.repo || null, item.architecture.required);
    item.base_check = bc.moved ? 'stale' : bc.known ? 'clean' : 'unknown';
    if (bc.moved) {
      // FIRST inside this block, ahead of threads and of pending CI. Everything
      // else here measures the branch against a merge base that no longer exists:
      // a thread serviced now is answered against the wrong diff, and a run we
      // wait for is validating code that is about to change anyway.
      baseMergeDuty(item, bc.moved, base);
    } else if (typeof unresolved === 'number' && unresolved > 0) {
      item.action = 'review-fix';
      item.unresolved = unresolved;
      item.why = `${unresolved} unresolved review thread(s)${(c.pending || 0) > 0 ? ` (CI still running — service them NOW: a fix pushes anyway and restarts that run)` : ''} — fix or reply with reasoning, then RESOLVE each one`;
    } else if (c.unavailable) {
      // The board could not READ this PR's check state (a 503, a rate limit, an
      // old `gh` rejecting `bucket`). Not "no checks", not "one check pending" —
      // `wait-ci` because looking again is the whole remedy, and the note says
      // what stopped the reading. Withholding only the landing actions, in the
      // same position `front.cjs` puts this bucket: base-merge and review-fix
      // above are real work that no `pr checks` failure says anything about, and
      // the permanent case (an old `gh`) would freeze them for the whole run.
      item.action = 'wait-ci';
      item.why = `check state unreadable: ${c.note || 'gh pr checks did not answer'} — not "no checks" and not green; `
        + 'the next state-sync reads again. Nothing to fix and nobody to ask.';
    } else if ((c.pending || 0) > 0) {
      item.action = 'wait-ci';
      item.why = `${c.pending} check(s) still running${unresolved === null ? ' — review threads unreadable this tick' : ''} — re-tick, do not block the main loop`;
    } else if (s.draft && !architectureReady) {
      // Certify BEFORE readying. Bundled together as one `finalize` these two
      // could not report separately, so a `violation` verdict and a clean one
      // ended the same way, and the action name itself was not a role the model
      // ladder knows — it got logged as one anyway.
      item.action = 'arch-review';
      // A verdict recorded for another head is not a missing verdict, and saying
      // "no trailer" about a body that visibly has one sends the agent looking
      // for the wrong thing. The remedies differ, so the sentences do.
      item.why = gateKind(s.gate, s.head_sha) === 'unrecorded'
        ? 'green draft, no `gate_status: arch-review=conform` trailer — judge the diff against the ADRs and record the verdict'
        : `green draft, ${gateWhy(s.gate, s.head_sha)} — judge THIS head against the ADRs and record the verdict again`;
    } else if (s.draft && heldForNoCi(c)) {
      // Certified, and the only thing left is the readying — which is the step
      // that hands the PR to this guard's own merge. Nothing ran on this branch,
      // so that step is withheld and the PR stays a draft, which is what a draft
      // says. The board answers `waiting.merge_human` for the same state.
      item.action = 'human-merge';
      item.why = `${NO_CI_WHY} Left as a draft — readying it is the step that hands it to the guard's own merge.`;
    } else if (s.draft) {
      item.action = 'undraft';
      item.why = `green, architecture ${item.architecture.status}, still a draft — ready it (gh pr ready)`;
    } else if (item.architecture.required && !architectureReady && s.review_decision !== 'CHANGES_REQUESTED') {
      item.action = 'arch-review';
      item.why = 'integration target requires a fresh authenticated verdict on the exact live head and base';
    } else if (t.checkpoint === 'review' && !reviewCheckpointReady(s)) {
      item.action = 'human';
      item.why = 'awaiting human review';
    } else if (needsHuman(t) && t.checkpoint !== 'review') {
      // Only an UNANSWERED checkpoint is the human's. A pre-authorized one
      // (ADR-001 D6) falls through to the ordinary chain below: the person
      // supplied that judgement while approving the ticket set, so what is left
      // is the run's. Nothing else is relaxed for it — the conform trailer, the
      // review threads and the stacked base are all still ahead.
      item.action = 'human';
      item.why = 'human_checkpoint — the approval and the merge are the human\'s';
    } else if (reviewStandsAlone(s.review_decision, unresolved)) {
      // A verdict with nothing left to service. review-fix was dispatched at it
      // regardless of the thread count, came back having done nothing, and the
      // repeated signature escalated the ticket after the attempt budget — paid
      // work re-deciding a state only a reviewer can move. NOT in ACTIONABLE:
      // the board answers `waiting.human` for the same PR.
      const asked = reviewState.bot_changes_only && reviewRequested(id, s.pr, reviewState.head_sha || s.head_sha);
      if (reviewState.bot_changes_only && !asked) {
        item.action = 'rerequest';
        item.why = 'CHANGES_REQUESTED is only a bot\'s and no thread is open — ask it to review this head again, once';
      } else {
        item.action = 'wait-human';
        item.why = asked ? 'the bot was asked to review this head again; the park lifts by itself when its verdict moves' : REVIEW_STANDS_WHY;
      }
    } else if (s.review_decision === 'CHANGES_REQUESTED') {
      // Reached only with an UNKNOWN thread count (a real 0 is the branch above,
      // and >0 was handled at the top of this block). Fail towards the work: the
      // fixer reads the threads itself, and an API hiccup must not park a PR on a
      // person.
      item.action = 'review-fix';
      item.why = 'CHANGES_REQUESTED, and the thread count could not be read this tick — '
        + 'read them yourself and service them (a bot can be wrong: a reasoned reply is a valid resolution)';
    } else if (!architectureReady) {
      item.action = 'arch-review';
      item.why = gateKind(s.gate, s.head_sha) === 'unrecorded'
        ? 'green and out of draft, but no `gate_status: arch-review=conform` trailer — the architecture verdict was never recorded'
        : `green and out of draft, but ${gateWhy(s.gate, s.head_sha)} — the recorded verdict does not cover what is on the branch; judge THIS head and record it again`;
    } else if (AUTO_MERGE && s.merge_scope === 'stacked' && checkpointParentOf(id)) {
      // Ready in every respect, and still not ours to land: the base is an open
      // human_checkpoint parent. `merge` would be refused by the gate anyway —
      // this exists so the duty says the true reason instead of routing it to
      // `human-merge`, whose text ("awaiting merge") hides which human and why.
      // The hold is the same for a PRE-AUTHORIZED parent — pre-authorization
      // covers that parent's own merge, never a merge INTO it — but who is being
      // waited for is not, and the remedies differ, so the reason says which.
      const cpParent = checkpointParentOf(id);
      item.action = 'wait-parent';
      item.why = needsHuman(tickets[cpParent])
        ? `green + conform, but its base is ${cpParent} — a human_checkpoint PR still open. `
          + 'Landing now would rewrite the diff that person is reading; it merges once they land theirs.'
        : `green + conform, but its base is ${cpParent} — a pre-authorized human_checkpoint PR still open. `
          + 'Nobody is reading it, but it lands first; this one follows once it does.';
    } else if (AUTO_MERGE && s.merge_scope === 'stacked' && diamondHold(id)) {
      item.action = 'wait-parent';
      item.why = `green + conform, but its ${diamondHoldWhy(diamondHold(id), s.epic || (tickets[id] || {}).epic)}`;
    } else if (AUTO_MERGE && s.merge_scope === 'stacked' && heldForNoCi(c)) {
      // Ready in every other respect, and nothing verified it. `mergeOne` refuses
      // this against LIVE GitHub; the duty says so first, so the guard is not
      // handed an action its own gate will decline.
      item.action = 'human-merge';
      item.why = NO_CI_WHY;
    } else if (AUTO_MERGE && s.merge_scope === 'stacked') {
      // One arm, one `limbBaseOf` call — folded together per Copilot review on
      // #66: the limb check and the plain merge used to be two branches each
      // re-scanning `tickets` via `limbBaseOf`'s `Object.entries().find()`.
      // Ready in every other respect; `mergeOne` refuses a limb base (PR #52's
      // shape) against LIVE GitHub regardless, so say so first here rather than
      // hand the guard an action its own gate will decline every round.
      const limbId = limbBaseOf(id, base);
      if (limbId) {
        item.action = 'human-merge';
        item.why = `green + conform, but its ${limbRemedy(id, base, limbId)}`;
      } else {
        item.action = 'merge';
        item.why = `green + conform → squash into ${base}`;
      }
    } else {
      item.action = 'human-merge';
      item.why = AUTO_MERGE
        ? `PR targets ${base} (the integration branch) — only a human merges that`
        : `green and conform — awaiting merge (${AUTO_MERGE_WHY})`;
    }

    }

    // AFTER the whole chain, because ci-fix is assigned in the OUTER branch and
    // review-fix in the inner one — placed inside either, the other misses it.
    // A push to an APPROVED PR dismisses the approval — silently, from the
    // human's point of view: they approved one diff and woke up un-approving
    // another. The fix still has to be pushed (a red check or an open thread on
    // an approved PR is real work), so this is not a refusal; it is the duty
    // carrying the fact, so the fixer says so in the PR comment instead of the
    // human discovering it. Field-observed: a conveyor push over an approval
    // cost an apology and a re-review round.
    if ((item.action === 'ci-fix' || item.action === 'review-fix') && s.review_decision === 'APPROVED') {
      item.dismisses_approval = true;
      item.why += ' — NOTE: this PR is APPROVED, and your push will dismiss that approval; say so explicitly in the PR comment so the reviewer knows why they are re-approving';
    }
    if (c.none_reported) item.checks_note = 'no CI checks reported — "green" here means "nothing ran"';
    items.push(item);
  }
  // SHALLOWEST FIRST. The guard serves the list in order, so a root whose base is
  // the epic is reached before anything stacked on it — which is the whole point
  // of `wait-parent` above: the order and the deferral say the same thing twice,
  // once for a caller that reads the actions and once for a caller that just
  // takes the first item.
  return items.sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || String(a.ticket).localeCompare(String(b.ticket)));
}

// Every actionable name here is either a role the model ladder knows
// (`ci-fix`, `review-fix`, `arch-review`) or a mechanical step the guard does
// itself (`undraft` — one `gh pr ready`, no agent, no model). The old catch-all
// `finalize` was neither, which is how it ended up in the journal as a role
// `model <role>` declines to route.
//
// `base-merge` is the mechanical kind: `base-merge.cjs` does the work and the
// only judgement left is a conflict inside the ticket's own declared files, so a
// fixer dispatched for it runs at the `ci-fix` tier (that IS the role to pass to
// `model <role>` and to record on an attempt — `base-merge` is an action, never a
// role). The duty is journalled as `base_merge`, which is deliberately not an
// `attempt`: charging a mechanical merge to a ticket's repair record would spend
// its attempt budget on work no hypothesis was ever wrong about.
//
// It does NOT journal itself, and this comment said it did. `base-merge.cjs`
// contains zero `log-event` calls; `log-event.cjs`'s own header describes the
// event as "the guard's `base-merge` duty recording itself", so the CALLER is
// the writer and the script never was. Corrected 2026-09-09 —
// `.planning/backlog/` carries the gap on the guard's path, whose reference file
// still names no caller.
const ACTIONABLE = new Set(['ci-fix', 'review-fix', 'arch-review', 'undraft', 'merge', 'base-merge', 'rerequest']);

// The one line an invalid configuration is allowed to produce, and the reason it
// is a line and not a board: every action `duty` hands out is a dispatch decision
// taken from the policy, so composing a board here would be improvising one.
const CONFIG_INVALID_LINE = CFG_VALID ? null
  : `config-invalid: ${CFG_ERROR.relative} — ${CFG_ERROR.message}. The guard is standing down: `
    + 'no PR is driven and nothing is merged until the file parses. Fix the file (there is no flag).';

function dutySummary() {
  // No items, and none of the buckets a caller might act on. `clear` is FALSE
  // because nothing is finished — a person owes a one-line fix, and reporting
  // `clear: true` here would tell the run the tail was handled.
  if (!CFG_VALID) {
    return {
      config_valid: false,
      config_error: CFG_ERROR,
      config_invalid: CONFIG_INVALID_LINE,
      auto_merge: 'off',
      auto_merge_note: CONFIG_REFUSAL,
      guarded: 0,
      items: [],
      actionable_count: 0,
      waiting_count: 0,
      human_count: 0,
      parked_count: 0,
      clear: false,
    };
  }
  const handoffs = epicView ? Object.fromEntries(Object.entries(handoffCheckpoint())
    .filter(([id]) => selected(id))) : null;
  const items = dutyItems(handoffs || {});
  const pendingHandoffs = handoffs ? Object.values(handoffs).some(handoff => handoff.status !== 'verified')
    || [...OWNED].some(id => selected(id) && state[id]?.status === 'merged' && !handoffs[id]) : false;
  const actionable = items.filter((i) => ACTIONABLE.has(i.action));
  const waiting = items.filter((i) => i.action === 'wait-ci');
  // `wait-human` joins them: a standing CHANGES_REQUESTED nobody can service is
  // a PR waiting on a person exactly as a checkpoint is, and counting it as
  // anything else would report it as either work or a fixpoint.
  const human = items.filter((i) => i.action === 'human' || i.action === 'human-merge' || i.action === 'wait-human');
  const parked = items.filter((i) => i.action === 'parked');
  return {
    auto_merge: AUTO_MERGE ? 'epic' : 'off',
    auto_merge_note: AUTO_MERGE ? null : AUTO_MERGE_WHY,
    guarded: items.length,
    items,
    actionable_count: actionable.length,
    waiting_count: waiting.length,
    human_count: human.length,
    parked_count: parked.length,
    ...(handoffs ? { handoffs } : {}),
    // The sentinel's own stop condition: nothing to do AND nothing still moving.
    // A PR waiting on CI is NOT clear — the guard has to come back to it.
    clear: actionable.length === 0 && waiting.length === 0 && !pendingHandoffs && !epicView?.outstandingEffects.length,
  };
}

function formatDuty(d) {
  // Exactly one line: the header plus "NOT clear — 0 actionable now, 0 waiting on
  // CI" reads as a bug in the guard rather than as a fact about the file.
  if (d.config_valid === false) return [d.config_invalid];
  const lines = [`sentinel duty: ${d.guarded} PR(s) under guard | auto-merge: ${d.auto_merge}${d.auto_merge_note ? ` (${d.auto_merge_note})` : ''}`];
  for (const i of d.items) {
    const where = i.repo ? `@${i.repo}` : '';
    lines.push(`  ${i.action.padEnd(11)} ${i.ticket}${where} PR #${i.pr} — ${i.why}`);
    if (i.checks_note) lines.push(`    ⚠ ${i.checks_note}`);
  }
  lines.push(d.clear
    ? `sentinel: clear — nothing to drive${d.human_count ? `; ${d.human_count} PR(s) wait on a human` : ''}`
    : `sentinel: NOT clear — ${d.actionable_count} actionable now, ${d.waiting_count} waiting on CI. Keep guarding.`);
  return lines;
}

if (cmd === 'duty') {
  const d = dutySummary();
  if (asJson) process.stdout.write(JSON.stringify(d, null, 2) + '\n');
  else for (const line of formatDuty(d)) console.log(line);
  process.exit(0);
}

// ── merge: the guarded ticket-PR → stack merge ──────────────────────────────
// Everything here is re-verified against live GitHub. The cached snapshot is
// minutes old, and "it was green last tick" is exactly the reasoning that lands
// a red commit on the epic.
async function mergeOne(id, reconcileOnly = false) {
  try { return await mergeTicket(id, reconcileOnly); }
  catch (error) {
    return { ticket: id, pr: state[id]?.pr ?? null, merged: false, dry_run: dryRun, blockers: [error.message], retargeted: [] };
  }
}

async function mergeTicket(id, reconcileOnly) {
  const s = state[id];
  const t = tickets[id] || {};
  const res = { ticket: id, pr: s ? s.pr : null, merged: false, dry_run: dryRun, blockers: [], retargeted: [] };
  const block = (why) => { res.blockers.push(why); return res; };

  // Before anything else, including the ticket lookup: a corrupt config is the
  // loudest fact about this invocation, and `unknown ticket` would send a reader
  // looking at the graph for a defect that is in one file it can open.
  if (!CFG_VALID) return block(CONFIG_REFUSAL);
  if (!selected(id)) return block('ticket is outside the approved Sentinel scope');
  if (!s) return block('unknown ticket (not in delivery-state.json)');
  let live;
  let handoff;
  let repository;
  if (epicBinding) {
    if (!['pr-open', 'merged'].includes(s.status) && !handoffOf(id)) return block('ticket has no known active PR');
    repository = repositorySlug(t.repo || s.pr_binding?.repo);
    handoff = handoffOf(id);
    if (handoff && !sameRepo(handoff.repository, repository)) return block('the repository differs from the durable merge intent');
    live = handoff ? exactPr(repository, handoff.parent.number) : knownPr(id, repository);
    const target = handoff?.target || (s.status === 'merged' ? s.merged_into : s.pr_base) || t.pr_base;
    if ((s.pr && s.pr !== live.number) || (s.head_sha && s.head_sha !== live.headRefOid)
        || (s.status === 'merged' && s.merged_into && s.merged_into !== live.baseRefName)
        || (handoff && !sameSubject(live, handoff.parent, handoff.target))) {
      return block('the live PR identity, head or target differs from the delivery snapshot or durable merge intent');
    }
    if (live.state === 'MERGED') {
      if (dryRun) return block('live PR is merged; the merge handoff requires reconciliation');
      if (handoff?.status === 'verified') {
        if (live.mergeCommit?.oid !== handoff.landingOid) return block('the live merge commit differs from the verified handoff');
        const verified = controller.readMergeHandoff(owner, id, undefined, { publication: upgradedLegacy });
        if (verified) {
          const cascade = await repairChildren(id, verified);
          return { ...res, pr: live.number, merged: true, base: verified.target, cascade,
            merged_head: verified.parent.headOid, landing_oid: verified.landingOid, handoff: verified };
        }
      }
      const intent = handoff || mergeIdentity(id, live, repository, target);
      if (upgradedLegacy) effectAuthority(live, id);
      controller.protectEpicTargets(owner, [effectTarget(live, id)]);
      handoff = writeHandoff(id, intent.intentId, current => current || intent);
      res.pr = live.number;
      res.base = target;
      return finishHandoff(id, handoff, live, res);
    }
    if (reconcileOnly && !handoff) return null;
    const mergeClaim = handoff && controller.readEffect(owner || epicScope, handoff.intentId).claim;
    if (mergeClaim?.status === 'linked' && !guardedPrCanContinue(controller.readEpic(epicScope), mergeClaim)) {
      return dryRun ? block('merge handoff is pending authoritative landing evidence') : finishHandoff(id, handoff, live, res);
    }
    if (live.state !== 'OPEN' || live.baseRefName !== target || !validOid(s.head_sha)) {
      return block('live PR state, head or base is unavailable for a managed merge');
    }
    if (PARKED.has(id)) return block('the ticket is parked by its epic controller');
    const parent = t.primary_parent;
    if (parent && OWNED.has(parent) && state[parent]?.status === 'merged' && handoffOf(parent)?.status !== 'verified') {
      return block(`${parent} still needs a verified merge handoff`);
    }
  }
  if (!AUTO_MERGE) return block(`auto-merge refused: ${AUTO_MERGE_WHY}`);
  if (s.status !== 'pr-open') return block(`status is ${s.status}, not pr-open`);
  if (!s.pr) return block('no PR recorded for the ticket');
  if (needsHuman(t) && t.checkpoint !== 'review') return block('human_checkpoint ticket — the merge is the human\'s by contract');
  // WHY this checkpoint was passable, recorded on the result and, below, on the
  // journal line. Design-time authorization is only defensible if it is auditable
  // afterwards: without this the board cannot tell "a human approved this in
  // advance" from "the guard merged a checkpoint it should have refused".
  // Set here rather than at the merge call so a `--dry-run` reports it too.
  if (t.human_checkpoint && t.checkpoint !== 'review' && t.preauthorized === true) res.preauthorized = true;

  const repo = repository || s.repo || null;
  const view = gh(['pr', 'view', String(s.pr), ...repoArg(repo), '--json',
    'number,state,isDraft,baseRefName,baseRefOid,headRefName,headRefOid,isCrossRepository,createdAt,mergeStateStatus,reviewDecision,author,body'], { tolerate: true });
  if (typeof view !== 'string') return block(`gh pr view failed: ${view.error}`);
  let pr;
  try { pr = JSON.parse(view); } catch (e) { return block(`gh pr view returned unparseable JSON (${e.message})`); }

  if (pr.number !== s.pr || !validBranch(pr.headRefName) || pr.isCrossRepository === true) {
    return block('live PR number, repository or head branch is unverified');
  }
  if (live && (live.headRefName !== pr.headRefName || live.headRefOid !== pr.headRefOid || live.baseRefName !== pr.baseRefName)) {
    return block('the live PR changed while verifying the merge gates');
  }
  res.base = pr.baseRefName;
  if (s.head_sha && s.head_sha !== pr.headRefOid) return block('live PR head differs from the current delivery snapshot; sync again');
  if (pr.state !== 'OPEN') return block(`PR is ${pr.state}, not OPEN`);
  if (pr.isDraft) return block('PR is still a draft — the conform gate has not been passed');
  if (t.checkpoint === 'review') {
    if (!reviewCheckpointApproval(pr, repo)) return block('awaiting human review');
    res.checkpoint = 'review';
  }

  // The stack boundary. A ticket PR may only land on the phase epic or on a
  // parent ticket's branch, both inside its own repo AND inside its own PHASE.
  // Anything else — above all the integration branch — is out of the sentinel's
  // mandate.
  //
  // The set used to be every ticket branch in the repository, from every phase.
  // A `pr_base` naming another phase's branch — hand-edited, or read off a stale
  // graph by a resumed run — passed this check and would have been squashed
  // there, into an epic quarantining different work. A phase is the unit the
  // epic quarantines, so it is the unit the boundary measures. A graph whose
  // tickets carry no `phase` at all is unaffected: they then all share the same
  // (absent) phase, which is the pre-existing behaviour.
  let integration;
  try { integration = integrationBranchOf(repo); }
  catch (error) { return block('integration branch unavailable: ' + error.message); }
  const phaseOf = (o) => (o && o.phase !== undefined && o.phase !== null ? String(o.phase) : null);
  const myPhase = phaseOf(t);
  const samePhaseTicketBranches = Object.entries(tickets)
    .filter(([, o]) => sameRepo(o.repo, t.repo) && phaseOf(o) === myPhase)
    .flatMap(([id, o]) => observedBranchesOf(id, o));
  const allowed = new Set([s.epic, t.epic, ...samePhaseTicketBranches].filter(Boolean));
  if (pr.baseRefName === integration) {
    res.architecture = architectureTarget({ base: pr.baseRefName, integrationBranch: integration });
    const checkout = localCheckout(repo, id);
    let admitted;
    try { admitted = checkout && currentReviewAdmission({ worktreePath: ROOT, repo,
      pr: s.pr, graphDir: GRAPH_DIR }); }
    catch (error) { return block('authenticated current review unavailable: ' + error.message); }
    if (!admitted?.architecture.ready) return block('integration PR requires a fresh authenticated architecture verdict on its live head and base before human merge');
    return block(`PR targets the integration branch ${integration} — landing a phase there is a human's decision, never the sentinel's`);
  }
  if (!allowed.has(pr.baseRefName)) {
    return block(
      `PR base "${pr.baseRefName}" is neither the phase epic nor a ticket branch of this ticket's own phase` +
      `${myPhase ? ` (${myPhase})` : ''} in this repo — refusing to merge outside the stack`
    );
  }
  if (!owner && !epicBinding && !dryRun) {
    const slug = repositorySlug(repo);
    assertLegacyPr({ ...pr, repo: slug }, t.branch || s.branch);
    if (legacyGraphProtected) {
      const checked = knownPr(id, slug);
      if (!sameSubject(checked, { number: s.pr, branch: pr.headRefName, headOid: pr.headRefOid }, pr.baseRefName)
          || checked.state !== 'OPEN') return block('legacy merge has no verified live ticket PR');
    }
  }

  // The base may be inside the stack and STILL be a branch nobody may land on
  // yet: a parent whose ticket is a human_checkpoint and whose PR is still open.
  // Line 393 above refuses a checkpoint ticket's OWN merge; it says nothing about
  // merging INTO one, and that gap cost three of five escalations in a single
  // phase — the runs caught it themselves and held the merge by hand, citing this
  // exact check. Two things go wrong if the squash happens:
  //   * it folds the child's diff into the one a person is actively reading;
  //   * the post-merge retarget below sends that child's own children to the
  //     EPIC, which is incoherent with content sitting in a checkpoint branch.
  // Deliberately scoped to an OPEN parent: once the human lands it, the child
  // proceeds, which is exactly the unblock procedure those escalations described.
  // `parentIsMoving` is untouched on purpose — the checkpoint exception there is
  // right for driving a child to GREEN and wrong only for merging it.
  const baseTicket = Object.entries(tickets).find(
    ([baseId, o]) => sameRepo(o.repo, t.repo) && observedBranchesOf(baseId, o).includes(pr.baseRefName)
  );
  if (baseTicket) {
    const [baseId, baseObj] = baseTicket;
    if (baseObj.human_checkpoint && (state[baseId] || {}).status === 'pr-open') {
      // Pre-authorization does NOT lift this. It is a person approving THAT
      // ticket's diff at plan time, so it covers the parent's own merge and not
      // merges INTO it: a child squashed in first changes what lands under that
      // approval, and the post-merge retarget still sends the grandchildren to
      // the epic. The wait is the same; only who is being waited for differs, so
      // the refusal says which — the remedies are not the same.
      return block(needsHuman(baseObj)
        ? `base "${pr.baseRefName}" is ${baseId}, a human_checkpoint ticket whose PR is still open — ` +
          'squashing into it would rewrite the diff a person is reviewing. It merges once they land theirs.'
        : `base "${pr.baseRefName}" is ${baseId}, a pre-authorized human_checkpoint ticket whose PR is still ` +
          'open — nothing lands inside the diff that authorization named. It lands first; this one follows.');
    }

    // A base inside the stack whose own ticket has already MERGED is a LIMB, not
    // the stack — `parent-moving.cjs`'s `limbBaseOf` carries the shape (PR #52)
    // and the reason a cached BOARD read is sound here (`merged` is TERMINAL).
    // Shared with `dutyItems()` AND with `computeFront`, so neither the duty
    // chain nor the board can offer what this refuses.
    // `limbBaseOf` indexes canonical graph branches. Resolve the observed base
    // to its ticket first, then ask the shared predicate about that ticket's
    // canonical identity while keeping the live branch in the remedy.
    const limbId = limbBaseOf(id, baseObj.branch || pr.baseRefName);
    if (limbId) return block(limbRemedy(id, pr.baseRefName, limbId));
  }

  const hold = diamondHold(id);
  if (hold) return block(diamondHoldWhy(hold, (state[id] || {}).epic || (tickets[id] || {}).epic));

  if (pr.reviewDecision === 'CHANGES_REQUESTED') return block('review decision is CHANGES_REQUESTED');

  // The trailer AND the head it names, both from the live view: a verdict is
  // only a verdict about the diff it was rendered against. `head_sha` on the
  // board is minutes old, and "it was that diff last tick" is the same reasoning
  // this whole live re-verification exists to refuse.
  res.architecture = architectureTarget({ base: pr.baseRefName, integrationBranch: integration });
  const gate = res.architecture.required ? readGate({ repo, sha: pr.headRefOid, body: pr.body }) : null;
  if (res.architecture.required && !gateConform(gate, pr.headRefOid)) {
    return block(gateKind(gate, pr.headRefOid) === 'unrecorded'
      ? 'no `merge-gate` status (nor legacy `gate_status: arch-review=conform` trailer) on this head — the architecture verdict is not recorded'
      : `${gateWhy(gate, pr.headRefOid)} — arch-review is owed again on this head before it can land`);
  }
  res.gate = gate;

  const checks = ghChecks(s.pr, repo);
  res.checks = checks;
  // ASKED FIRST, ahead of the tallies, because an `unavailable` answer has all of
  // them at zero: `failing === 0 && pending === 0` is the green test, so the
  // arithmetic below would pass a PR whose checks nobody read. This is the same
  // shape of refusal as the errored `gh compare` at the end of this gate — an
  // unknown is not a pass — and the note is quoted so the refusal is actionable
  // rather than a dead end. No park and no human is asked: the next tick reads
  // again, and `state-sync` records the same fact for the board.
  if (checks.unavailable) {
    return block(
      `the check state could not be read: ${checks.note || 'gh pr checks did not answer'} — a green cannot be told ` +
      'from a red without it, so the merge is refused rather than guessed. Nothing to fix; the next tick reads again.'
    );
  }
  if (checks.failing > 0) return block(`${checks.failing} failing check(s)`);
  if (checks.pending > 0) return block(`${checks.pending} check(s) still running`);
  // Б3. `failing === 0 && pending === 0` is the green test, and an EMPTY check
  // list satisfies it without anything having run. This used to merge and leave
  // a note about it; the note was the only witness, and nobody reads a note at
  // 3am. The refusal names the setting, because the remedy is a decision a
  // person makes once per repository rather than work anyone can do.
  if (heldForNoCi(checks)) return block(NO_CI_WHY);
  if (checks.none_reported) {
    res.checks_note = 'no CI checks reported — merged on a PR where nothing ran '
      + '(allowed by delivery_pipeline.merge_without_ci)';
  }

  const threads = runBounded('node', [path.join(__dirname, 'reviewers.cjs'), 'unresolved', String(s.pr), ...repoArg(repo)], {
    timeoutMs: REVIEWER_TIMEOUT_MS, ...remoteContext,
  });
  if (threads.status !== 0) {
    return block(`could not read the review threads (${diagnostic(threads)}) — refusing to merge blind`);
  }
  let reviewState = null;
  let unresolved = null;
  try {
    reviewState = JSON.parse(threads.stdout);
    unresolved = reviewState.unresolved_count;
  } catch { unresolved = null; }
  if (typeof unresolved !== 'number') return block('review threads unreadable — refusing to merge blind');
  const reviewRequest = owner && currentReviewRequest(live);
  if (reviewRequest && (['reserved', 'linked'].includes(reviewRequest.claim?.status)
      || (!reviewRequest.claim && (reviewRequest.prepared || reviewRequest.reconciled.size)))) {
    if (dryRun) return block('an incomplete review request would be resumed before merging');
    const request = await rerequestReviewOnce(id, s.pr, pr.headRefOid, repo, live);
    return block(request.error ? `review re-request remains unresolved (${request.error})`
      : request.already ? 'review already requested on this head; waiting for review'
        : `re-requested ${request.reviewers.join(', ')} on this head; waiting for review`);
  }
  if (pr.mergeStateStatus === 'BLOCKED') return block('GitHub reports the merge as BLOCKED (branch protection: a required review or check is missing)');
  if (reviewState.review_fresh === false) {
    if (reviewState.stale_bot_only && pr.headRefOid) {
      const remedy = reviewState.remedy || `reviewers.cjs reinit ${s.pr} --force`;
      if (dryRun) return block(`stale bot approval — would re-request review once; if still stale, run ${remedy}`);
      const request = await rerequestReviewOnce(id, s.pr, pr.headRefOid, repo, live || { ...pr, repo: repositorySlug(repo) });
      if (request.already) {
        const reason = `stale bot approval remains after one re-request on this head — ${remedy}`;
        if (owner) {
          controller.updateEpic(owner, (cp, epic) => {
            if (!currentMode(epic) || !epic.membership.includes(id)) throw new Error('the ticket is outside the current epic');
            cp.parks[id] = { reason, head_sha: pr.headRefOid };
          });
        } else if (!ESCALATED[id]) {
          const marked = runBounded('node', [path.join(__dirname, 'escalation-record.cjs'),
            'mark', id, reason, '--graph', GRAPH_DIR], { timeoutMs: REVIEWER_TIMEOUT_MS });
          if (marked.status !== 0) return block(`${reason}; escalation record failed (${diagnostic(marked)})`);
        }
        return block(`escalated: ${reason}`);
      }
      if (request.error) return block(`stale bot approval; re-request failed (${request.error}) — escalate: ${remedy}`);
      return block(`stale bot approval — re-requested ${request.reviewers.join(', ')} on this head; waiting for review`);
    }
    return block(`${reviewState.review_freshness_reason || 'the approved review is stale'} — review approval must cover the current head`);
  }
  if (unresolved > 0) return block(`${unresolved} unresolved review thread(s)`);
  res.unresolved = 0;

  // DIRTY = merge conflicts, BEHIND = the base moved under it. Both need work in
  // the worktree, not a retry: say which, so the guard fixes the right thing.
  // MERGE the base in; do not rebase. A ticket branch with an open PR has been
  // pushed, so rebasing it requires a force-push — which this same guard forbids
  // two rules down, dismisses a human approval, and re-anchors every reviewer
  // thread we just drove to zero. The usual argument for rebasing is a clean
  // history, and it does not apply here: the PR lands with `--squash`, so the
  // epic gets exactly one commit per ticket whatever the branch looks like.
  if (pr.mergeStateStatus === 'DIRTY') {
    return block(
      `merge conflicts with the base — use sentinel.cjs act ${id} --action base-merge --graph ${GRAPH_DIR}`
    );
  }

  // @invariant: only GitHub's own BEHIND refuses; a moved epic or stacked base lands by ancestry.
  if (pr.mergeStateStatus === 'BEHIND') {
    return block(
      `the base moved: ${pr.baseRefName}. Run sentinel.cjs act ${id} --action base-merge --graph ${GRAPH_DIR}`
    );
  }

  if (dryRun) {
    res.would_merge = true;
    return res;
  }

  if (owner) {
    const current = exactPr(repo, s.pr);
    const intent = handoff || { ...mergeIdentity(id, live, repo, pr.baseRefName),
      ...(res.preauthorized ? { preauthorized: true } : {}), ...(res.checkpoint ? { checkpoint: res.checkpoint } : {}) };
    if (!sameSubject(current, intent.parent, intent.target)) return block('the live PR changed before merge submission');
    if (upgradedLegacy) effectAuthority(current, id);
    controller.protectEpicTargets(owner, [effectTarget(current, id)]);
    handoff = writeHandoff(id, intent.intentId, prior => prior || intent);
    if (current.state === 'OPEN' && effectAttempt(intent.intentId, effectTarget(current, id), {
      action: 'merge', head: intent.parent.headOid, base: intent.target,
      details: { ticket: id, epic: intent.epic, ...(upgradedLegacy ? { base_oid: intent.sourceBaseOid } : {}) },
    }, () => {
      const observed = exactPr(repo, s.pr);
      if (!sameSubject(observed, intent.parent, intent.target)
          || upgradedLegacy && observed.state === 'OPEN' && observed.baseRefOid !== intent.sourceBaseOid) {
        throw new Error('the live PR changed before its reserved merge');
      }
      return observed.state === 'OPEN';
    })) {
      const out = await submitPrEffect(intent.intentId, id,
        ['pr', 'merge', String(s.pr), '--repo', `github.com/${repo}`, '--squash', '--match-head-commit', intent.parent.headOid],
        () => exactPr(repo, s.pr), { ...intent.parent, base: intent.target, baseOid: intent.sourceBaseOid });
      if (!out.unsubmitted) handoff = writeHandoff(id, intent.intentId, current => current.status === 'verified' ? current : {
        ...current, status: typeof out === 'string' ? 'submitted' : 'uncertain',
        submission: typeof out === 'string' ? 'acknowledged' : 'ambiguous',
      });
      const observed = exactPr(repo, s.pr);
      if (observed.state === 'OPEN' && typeof out === 'string') {
        handoff = writeHandoff(id, intent.intentId, current => current.status === 'submitted'
          ? { ...current, submission: 'queued' } : current);
      }
      return finishHandoff(id, handoff, observed, res);
    }
    return finishHandoff(id, handoff, exactPr(repo, s.pr), res);
  }

  // --squash: one ticket, one commit on the epic. The branch is deliberately NOT
  // deleted — the reaper owns that and only for `reapable` tickets, because a
  // cascade child may still be based on this branch.
  //
  // --match-head-commit: every gate above was checked against `pr.headRefOid`,
  // and a concurrent push can replace the head between the last check and this
  // call — the fixer that is servicing this very PR is one such push. `gh` has
  // the flag for exactly that race, so the merge either lands the diff the gate
  // judged or fails loudly. Omitted when the live view reports no head at all
  // (a pre-head-binding PR): the flag needs a value to pin, and an empty one is
  // a malformed call, not a weaker check.
  assertLegacyPr({ ...pr, repo: repositorySlug(repo) }, t.branch || s.branch);
  const merged = gh(['pr', 'merge', String(s.pr), ...repoArg(repo), '--squash',
    ...(pr.headRefOid ? ['--match-head-commit', pr.headRefOid] : [])], { tolerate: true });
  if (typeof merged !== 'string') return block(`gh pr merge failed: ${merged.error}`);
  if (pr.headRefOid) res.merged_head = pr.headRefOid;
  res.merged = true;
  // Cascade children based on THIS branch now have to move onto the epic —
  // GitHub does it by itself when the head branch is deleted, and we do not
  // delete it here, so finish the job idempotently.
  //
  // The children come from the GRAPH and their PRs are read LIVE. This loop used
  // to walk cached `state` alone, so a child whose PR opened after the last sync
  // was invisible to it: that PR kept pointing at a branch whose content had
  // just been squashed away, went DIRTY on the next sync, and waited for a
  // person. ONE `gh pr list --head` per child — a new call, and it is on the
  // MERGE path, not the tick: the conveyor's tick rate is state-sync's, and a
  // merge is rare next to a round of syncing.
  const epic = s.epic || t.epic;
  // @contract: children follow the merged branch to where it landed: the epic or an open stack branch.
  const destination = pr.baseRefName || epic;
  if (epic) {
    // Candidates from both directions, so neither a graph without state nor
    // state without a graph edge is missed. The graph half is the fix; the state
    // half preserves what the old loop could already see (a child whose
    // `primary_parent` the graph does not record, but whose PR points here).
    const candidates = new Map();
    const addCandidate = (childId, branches) => {
      const current = candidates.get(childId) || [];
      for (const branch of branches) {
        if (branch && !current.includes(branch)) current.push(branch);
      }
      if (current.length) candidates.set(childId, current);
    };
    for (const [childId, o] of Object.entries(tickets)) {
      if ((o.repo || null) !== repo) continue;
      if (o.primary_parent !== id) continue;
      addCandidate(childId, observedBranchesOf(childId, o));
    }
    for (const [childId, childState] of Object.entries(state)) {
      if ((childState.repo || null) !== repo) continue;
      if (childState.pr_base !== pr.headRefName) continue;
      addCandidate(childId, observedBranchesOf(childId, tickets[childId] || childState));
    }
    for (const [childId, branches] of candidates) {
      let rows = null;
      const queryErrors = [];
      // Query the canonical name first for compatibility with old state, then
      // the observed name when the canonical slug has no live PR. Stop at the
      // first non-empty answer so a PR is never retargeted twice.
      for (const branch of branches) {
        const live = gh(['pr', 'list', '--head', branch, ...repoArg(repo), '--state', 'open',
          '--json', 'number,baseRefName'], { tolerate: true });
        if (typeof live !== 'string') {
          queryErrors.push(`${branch}: ${live.error}`);
          continue;
        }
        try {
          const parsed = JSON.parse(live);
          if (!Array.isArray(parsed)) {
            queryErrors.push(`${branch}: unreadable output`);
            continue;
          }
          rows = parsed.map((r) => ({ ...r, from: 'live' }));
          if (rows.length) break;
        } catch {
          queryErrors.push(`${branch}: unreadable output`);
        }
      }
      if (rows === null) {
        // gh could not answer. Fall back to the cached board — it is what we had
        // before this query existed — and SAY SO on the result: a silent
        // fallback is how a child left on a squashed base becomes a person's
        // problem hours later.
        const cs = state[childId] || {};
        rows = cs.status === 'pr-open' && cs.pr && cs.pr_base === pr.headRefName
          ? [{ number: cs.pr, baseRefName: cs.pr_base, from: 'cache' }]
          : [];
        (res.retarget_warnings = res.retarget_warnings || []).push(
          `${childId}: could not list its open PRs (${queryErrors.join('; ') || 'unreadable output'}) — ` +
          (rows.length ? 'checking the recorded PR live' : 'the board knows of no PR on this base')
        );
      }
      for (const row of rows) {
        if (row.baseRefName !== pr.headRefName) continue; // already retargeted, or never based here
        let out;
        try {
          const live = exactPr(repositorySlug(repo), row.number);
          if (live.state !== 'OPEN' || !branches.includes(live.headRefName) || live.baseRefName !== pr.headRefName) {
            throw new Error('the live child PR no longer has the expected head and base');
          }
          assertLegacyPr(live, tickets[childId]?.branch, destination);
          out = gh(['pr', 'edit', String(row.number), ...repoArg(repo), '--base', destination], { tolerate: true });
        } catch (error) { out = { error: error.message }; }
        res.retargeted.push({
          ticket: childId, pr: row.number, base: destination, from: row.from,
          ok: typeof out === 'string', error: typeof out === 'string' ? null : out.error,
        });
      }
    }
  }

  // THE ASSERTION, last and unconditional. Never a retro-active refusal — the
  // squash has happened and cannot be undone — and never a silent success: the
  // result carries the verdict, the merge line prints it, and an ALARM is
  // journalled by the same writer that owns the `merge` event above, so a run
  // that ends before anyone reads stdout has still recorded it.
  await recordLanding(id, pr, repo, res);
  return res;
}

async function recordLanding(id, pr, repo, res, handoff) {
  const t = tickets[id];
  const epic = state[id].epic || t.epic;
  const intent = handoff ? { intent_id: handoff.intentId, landing_oid: pr.mergeCommit.oid,
    outcome: handoff.outcome, submission: handoff.submission ?? null } : {};
  const event = handoff && (handoff.outcome === 'external' || !handoff.submission || handoff.submission === 'unacknowledged')
    ? 'merge_handoff' : 'merge';
  journal({ event, ticket: id, pr: pr.number, base: pr.baseRefName, repo, by: 'sentinel',
    ...intent, ...(res.preauthorized ? { preauthorized: true } : {}),
    ...(res.checkpoint ? { checkpoint: res.checkpoint } : {}) }, Boolean(handoff));
  res.reachability = await epicReceived({ t, pr, repo, epic, ticket: id, handoff });
  if (res.reachability.ok === false) {
    res.epic_unreachable = res.reachability.unreachable.map((u) => u.path);
    journal({
      event: 'epic_unreachable', ticket: id, pr: pr.number, base: pr.baseRefName, epic, ...intent,
      repo, paths: res.epic_unreachable, why: res.reachability.why, by: 'sentinel',
    }, Boolean(handoff));
  }
  return res.reachability;
}

function registeredCheckout(repo, ticket, branch) {
  const checkout = localCheckout(repo, ticket);
  if (!checkout) return null;
  const observed = admission.repositoryAndRoot(checkout, gitEnv);
  const rows = repair.gitProbe(checkout, ['worktree', 'list', '--porcelain', '-z'], gitEnv)
    .split('\0\0').map(row => row.split('\0')).filter(row => row.includes(`branch refs/heads/${branch}`));
  if (rows.length === 0) return null;
  if (rows.length !== 1 || !rows[0][0]?.startsWith('worktree ')) throw new Error('the ticket worktree is ambiguous');
  const worktree = rows[0][0].slice('worktree '.length);
  if (admission.repositoryAndRoot(worktree, gitEnv).common !== observed.common
      || repair.gitProbe(worktree, ['symbolic-ref', 'HEAD'], gitEnv).trim() !== `refs/heads/${branch}`) {
    throw new Error('the registered ticket checkout changed');
  }
  return worktree;
}

async function repairChild(ticket, pr, worktree, { parent, duty, stage, refresh } = {}) {
  const selectors = [...(parent ? ['--parent', parent] : []), ...(duty ? ['--duty', duty] : [])];
  const args = [path.join(__dirname, 'base-merge.cjs'), ticket, '--worktree', worktree, '--base', pr.baseRefName,
    '--graph', GRAPH_DIR, '--json', ...selectors];
  const env = remoteContext.env || gitEnv;
  const exact = refresh ? ['--expect-pr', String(refresh.pr), '--expect-head', refresh.head,
    '--expect-base-oid', refresh.base_head] : [];
  const invoke = async name => JSON.parse(await runEffectCommand(process.execPath,
    [...args, '--stage', name, ...(name === 'merge' ? exact : [])], {
    cwd: worktree, env, authorize() {},
  }) || '{}');
  if (stage === 'reconcile') return invoke('reconcile');
  if (stage !== 'publish') {
    let result;
    try { result = await invoke('reconcile'); }
    catch (error) {
      if (!/no verified merge reservation|requires a durable repair result/.test(error.stderr || '')) throw error;
    }
    if (!result || result.disposition === 'not_applied') await invoke('merge');
  }
  const published = await invoke('publish');
  const live = exactPr(pr.repo, pr.number);
  if (published.head !== live.headRefOid || live.state !== 'OPEN' || live.baseRefName !== pr.baseRefName
      || live.headRefName !== pr.headRefName) throw new Error('the confirmed post-repair PR head is unavailable');
  if (published.head !== published.previous_head) {
    const review = await rerequestReviewOnce(ticket, pr.number, live.headRefOid, pr.repo, live);
    if (review.error || !review.confirmed) throw new Error(review.error || 'reviewer reinitialization remains unverified');
    const journalArgs = [path.join(__dirname, 'log-event.cjs'), 'base_merge', `ticket=${ticket}`,
      `pr=${pr.number}`, `base=${live.baseRefName}`, `head=${live.headRefOid}`, `repo=${pr.repo}`, '--graph', GRAPH_DIR,
      duty ? '--duty' : '--effect', published.effect];
    const logged = runBounded(process.execPath, journalArgs, { cwd: worktree, env, timeoutMs: GH_TIMEOUT_MS });
    if (logged.status !== 0) throw new Error(diagnostic(logged));
  }
  return { ...published, action: 'wait-ci' };
}

async function repairChildren(parent, handoff) {
  const results = [];
  const explicitParks = new Set([...listFlag('parked'), ...Object.keys(ESCALATED), ...Object.keys(DRIFTED),
    ...Object.keys(controller.readEpic(epicScope).checkpoint.parks)]);
  for (const [ticket, child] of Object.entries(handoff.children)) {
    if (child.status !== 'verified' || !selected(ticket) || explicitParks.has(ticket)) continue;
    try {
      const pr = exactPr(handoff.repository, child.number);
      if (pr.state !== 'OPEN' || pr.baseRefName !== handoff.target || pr.headRefName !== child.branch) {
        throw new Error('the verified retarget no longer matches the child PR');
      }
      const worktree = registeredCheckout(handoff.repository, ticket, child.branch);
      if (worktree) results.push({ ticket, ...await repairChild(ticket, pr, worktree, { parent }) });
    } catch (error) {
      results.push({ ticket, status: 'held', reason: error.stderr?.trim() || error.message });
    }
  }
  return results;
}

async function performRemoteDuty(id, pr, action, evidence, submitArgs, episode) {
  const target = effectTarget(pr, id);
  const { baseRefName: base, headRefOid: head, headRefName: branch, number, repo } = pr;
  const reference = owner || bindEpic({ graphDir: GRAPH_DIR, phase: Number(/^\d+/.exec(String(tickets[id].phase))?.[0]) });
  const identity = [id, repo, number, head, base, action];
  let effect = 'sentinel-' + digest(episode ? [...identity, ...episode] : identity);
  if (owner) controller.assertTargetOwner(owner, target);
  let { claim } = controller.readEffect(reference, effect);
  if (!claim && episode) {
    const previousId = 'sentinel-' + digest(identity);
    const previous = controller.readEffect(reference, previousId).claim;
    if (previous) {
      claim = previous;
      effect = previousId;
    }
  }
  const before = evidence(claim?.operation.details);
  const observe = () => {
    const live = exactPr(repo, number);
    if (live.state !== 'OPEN' || !sameSubject(live, { number, branch, headOid: head }, base)
        || upgradedLegacy && live.baseRefOid !== (claim?.operation.details.base_oid || pr.baseRefOid)) {
      throw new Error('the live PR moved during the reserved Sentinel action');
    }
    if (owner) {
      if (!effectAuthority(live, id)) throw new Error('the epic is draining');
    } else assertLegacyPr(live, tickets[id].branch, undefined, { includeOutstanding: !claim });
    return evidence(claim?.operation.details || before.details);
  };
  if (claim?.status === 'settled') {
    if (!before.applied || claim.settlement?.disposition !== 'applied') {
      throw new Error('live evidence differs from the settled Sentinel action');
    }
    return { effect, applied: true, details: before.details };
  }
  if (!claim) {
    if (before.applied) return { applied: true, details: before.details };
    if (before.held) throw new Error('the prior workflow rerun requires live reconciliation');
    const made = controller.reserveEffect(reference, { intentId: effect, target, action: `sentinel-${action}`, head, base,
      details: { ticket: id, submitter_pid: process.pid, ...before.details,
        ...(upgradedLegacy ? { base_oid: pr.baseRefOid } : {}) } });
    if (!made.created || owner && !controller.linkEffect(owner, effect).granted) throw new Error('the Sentinel action is already reserved');
    claim = controller.readEffect(reference, effect).claim;
    const env = { ...gitEnv, GH_HOST: 'github.com' };
    delete env.GH_REPO;
    await runEffectCommand('gh', submitArgs(before.details), {
      cwd: ROOT, env, deadline: Date.now() + GH_TIMEOUT_MS,
      authorize(group) {
        if (observe().applied) throw new Error('the action changed before submission; reconcile it');
        if (owner) controller.updateEpic(owner, (cp, epic) => {
          if (!currentMode(epic)) throw new Error('the epic is draining');
          cp.recovery.sentinel_actions ??= {};
          if (cp.recovery.sentinel_actions[effect]) throw new Error('the action already has an attributed runner');
          cp.recovery.sentinel_actions[effect] = { group, pid: process.pid, epoch: owner.epoch };
        });
        else controller.registerLegacySentinelRunner(reference, effect, group);
      },
    });
  } else if (claim.operation.details.submitter_pid !== process.pid
      && effectProcessPresent(claim.operation.details.submitter_pid)) throw new Error('the prior Sentinel submitter is still active');
  const runner = owner ? controller.readEpic(epicScope).checkpoint.recovery.sentinel_actions?.[effect] : claim.runner;
  if (runner?.group && effectProcessPresent(-runner.group)) throw new Error('the prior Sentinel action still has live descendants');
  const after = observe();
  if (!after.applied) throw new Error('the prior Sentinel action requires live reconciliation');
  effectEvidence.set(effect, { disposition: 'applied', evidence: { ticket: id, repo, number, base, head, ...after.details },
    owner_quiescent: true });
  try { controller.settleEffect(reference, effect); }
  finally { effectEvidence.delete(effect); }
  return { effect, applied: true, details: after.details };
}

async function act(id, action) {
  if (!CFG_VALID || dryRun || !selected(id) || PARKED.has(id) || !tickets[id]) throw new Error('no current Sentinel authority for this ticket and action');
  const guard = valueFlag('guard');
  if (guard) {
    if (!owner) throw new Error('a detached guard requires the current epic owner');
    admission.verifyGuardMember({ graphDir: GRAPH_DIR, ticket: id, guard }, { env: remoteContext.env });
  }
  if (action === 'merge' || action === 'retarget') {
    if (action === 'merge') return mergeOne(id);
    const parent = tickets[id].primary_parent;
    if (!owner || !parent || !handoffOf(parent)?.children[id]) throw new Error('retarget requires a recorded parent handoff');
    return mergeOne(parent, true);
  }
  const admit = kind => admission.guardAdmit({ graphDir: GRAPH_DIR, ticket: id, action: kind, guard },
    { env: remoteContext.env });
  const repo = repositorySlug(tickets[id].repo || state[id]?.pr_binding?.repo);
  const pr = knownPr(id, repo);
  if (pr.state !== 'OPEN') throw new Error('the ticket does not have a verified open PR');
  if (!owner) assertLegacyPr(pr, tickets[id].branch, undefined,
    { includeOutstanding: !['base-merge', 'push', 'reconcile', 'rerun', 'undraft'].includes(action) });
  const item = action === 'reconcile' ? null : dutyItems().find(item => item.ticket === id);
  if (['ci-fix', 'review-fix', 'arch-review', 'finalize'].includes(action)) {
    if (!owner) {
      if (item?.action !== action && !(action === 'finalize' && item?.action === 'undraft')) throw new Error('the live legacy duty differs');
      return { ticket: id, action, pr: pr.number, repo, graph_dir: GRAPH_DIR };
    }
    return admit(action);
  }
  if (['base-merge', 'push', 'reconcile'].includes(action)) {
    if (action === 'base-merge' && runtime === 'codex' && item?.base_check === 'unknown')
      throw new Error('the live CI base could not be verified; resync before merging');
    const worktree = registeredCheckout(repo, id, pr.headRefName);
    if (!worktree) throw new Error('the ticket branch has no verified worktree');
    const refresh = action === 'base-merge' ? item?.base_refresh : null;
    if (refresh && (refresh.pr !== pr.number || refresh.head !== pr.headRefOid || refresh.base !== pr.baseRefName
        || refresh.base_head !== pr.baseRefOid)) throw new Error('the pinned CI refresh differs from the live PR');
    const parent = tickets[id].primary_parent;
    const handoff = owner && parent && controller.readMergeHandoff(owner, parent, id, { publication: upgradedLegacy });
    let duty = valueFlag('duty');
    if (owner && !duty && !handoff) {
      if (action !== 'base-merge' || !['base-merge', 'ci-fix'].includes(item?.action)) throw new Error('repair requires the exact durable duty');
      const bucket = ['fix', 'finalize', 'merge'].find(name => epicView.front.actionable[name].includes(id));
      duty = admit({ fix: 'ci-fix', finalize: 'finalize', merge: 'merge' }[bucket]).duty;
    }
    if (!owner && !['base-merge', 'ci-fix'].includes(item?.action) && action === 'base-merge') {
      throw new Error('the current legacy PR does not require base repair');
    }
    return repairChild(id, pr, worktree, { parent: handoff && !duty ? parent : null, duty, refresh,
      stage: action === 'push' ? 'publish' : action === 'reconcile' ? action : null });
  }
  if (action === 'rerequest') {
    const prior = owner && currentReviewRequest(pr);
    const request = prior?.claim;
    if (prior?.reconciled.size || request?.status === 'linked' || request?.settlement?.disposition === 'applied'
        && request.settlement.evidence.reference === 'review-rerequest-readback') {
      return rerequestReviewOnce(id, pr.number, pr.headRefOid, repo, pr);
    }
    const review = settlement(pr.number, repo);
    const staleApproval = review.review_fresh === false && review.stale_bot_only === true;
    if ((!staleApproval && review.bot_changes_only !== true) || review.unresolved !== 0) {
      throw new Error('the live feedback does not authorize a stale-bot rerequest');
    }
    return rerequestReviewOnce(id, pr.number, pr.headRefOid, repo, pr);
  }
  if (action === 'undraft') {
    const ready = () => {
      const live = repair.livePull(ROOT, repo, pr.number);
      if (live.head.sha !== pr.headRefOid || live.base.ref !== pr.baseRefName) throw new Error('the ready target moved');
      return { applied: !live.draft, details: { base_oid: live.base.sha } };
    };
    if (!ready().applied) {
      const checks = ghChecks(pr.number, repo);
      if (item?.action !== 'undraft' || checks.pending || checks.failing || checks.unavailable || !checks.total
          || settlement(pr.number, repo).unresolved !== 0) throw new Error('the current PR does not qualify to be marked ready');
      const review = currentReviewAdmission({ pr: pr.number, repo, worktreePath: ROOT, graphDir: GRAPH_DIR });
      if (!review.architecture.ready) throw new Error('the current reviews do not permit readying this draft');
    }
    return performRemoteDuty(id, pr, action, ready, () => ['pr', 'ready', String(pr.number), '--repo', repo]);
  }
  const env = { ...gitEnv, ...remoteContext.env, GH_HOST: 'github.com' };
  delete env.GH_REPO;
  const checked = runBounded('gh', ['pr', 'checks', String(pr.number), '--repo', repo, '--json', CHECK_FIELDS],
    { timeoutMs: GH_TIMEOUT_MS, ...remoteContext, env });
  let rows = null;
  try { if (!checked.error && checked.stdout.trim()) rows = JSON.parse(checked.stdout); } catch {}
  const checks = classify(rows);
  const failed = Array.isArray(rows) ? rows.filter(row => stateBucket(row) === 'fail').map(runIdOf) : [];
  const runs = [...new Set([...checks.cancelled_runs.map(row => row.run_id), ...failed].filter(Boolean))];
  const run = valueFlag('run') || (runs.length === 1 ? runs[0] : null);
  if (!/^[1-9]\d*$/.test(run || '')) throw new Error('there is no unique failed or cancelled workflow on the verified PR');
  const failureAttempt = 1;
  const rerunStore = createRepositoryEffectStore();
  const matchesRerun = (row, repositoryId) => row.repository_id === repositoryId && row.head === pr.headRefOid
    && (row.pr === pr.number || row.run_id === run || row.pr_aliases?.includes(pr.number) || row.run_aliases?.includes(run));
  const rerunEvidence = bound => {
    if (bound && bound.run !== run) throw new Error('this head already has a rerun reserved for a different workflow run');
    const workflow = remoteJson(repo, `actions/runs/${run}`);
    const repoId = workflow.repository?.id;
    if (String(workflow.id) !== run || workflow.head_sha !== pr.headRefOid || !Number.isSafeInteger(repoId) || repoId < 1
        || !sameRepo(workflow.repository?.full_name, repo) || !sameRepo(workflow.head_repository?.full_name, repo)
        || workflow.head_branch !== pr.headRefName || !Number.isSafeInteger(workflow.run_attempt) || workflow.run_attempt < failureAttempt) {
      throw new Error('the workflow does not belong to the verified PR head and repository');
    }
    const key = digest(['github.com', repoId, run, pr.headRefOid]);
    const history = Object.entries(rerunStore.read().reruns || {}).filter(([, row]) => matchesRerun(row, repoId));
    if (history.some(([, row]) => row.run_id !== run)) {
      throw new Error('this head already has a rerun reserved for a different workflow run');
    }
    const prior = history[0]?.[1];
    if (bound && (bound.repository_id !== repoId || bound.attempt !== failureAttempt || bound.rerun_key !== key)
        || prior && (history.length !== 1 || history[0][0] !== key || prior.attempt !== failureAttempt
          || !sameRepo(prior.repo, repo) || !['claimed', 'applied'].includes(prior.status))) {
      throw new Error('the selected workflow has conflicting failure episode evidence');
    }
    const applied = Boolean(prior) && workflow.run_attempt > failureAttempt;
    const details = { run, attempt: failureAttempt, repository_id: repoId, rerun_key: key };
    if (!applied && !(runs.includes(run) && workflow.status === 'completed'
        && ['cancelled', 'failure', 'timed_out'].includes(workflow.conclusion) && workflow.run_attempt === failureAttempt)) {
      throw new Error('the exact first workflow attempt is not eligible for rerun');
    }
    return { applied, details, held: Boolean(prior) };
  };
  const submit = details => {
    rerunStore.transact((shared, now) => {
      shared.reruns ??= {};
      if (Object.values(shared.reruns).some(row => matchesRerun(row, details.repository_id))) {
        throw new Error('this head already has a rerun to reconcile');
      }
      if (owner) {
        const marker = shared.protections[epicKey(epicBinding)];
        if (marker?.epoch !== epicBinding.epoch || marker.lease_id !== epicBinding.lease_id || marker.mode !== 'active') {
          throw new Error('the epic no longer owns the rerun target');
        }
      }
      shared.reruns[details.rerun_key] = { repository_id: details.repository_id, repo, pr: pr.number,
        head: pr.headRefOid, run_id: details.run, attempt: details.attempt, at: new Date(now).toISOString(),
        status: 'claimed', ...(owner ? { ticket: id, scope: { repository: epicBinding.repository,
          graph_dir: GRAPH_DIR, phase: epicBinding.phase } } : {}) };
    });
    return ['run', 'rerun', details.run, '--repo', repo, ...(failed.includes(details.run) ? ['--failed'] : [])];
  };
  const result = await performRemoteDuty(id, pr, action, rerunEvidence, submit, [run, failureAttempt]);
  const { details } = result;
  rerunStore.transact((shared, now) => {
    const row = shared.reruns?.[details.rerun_key];
    if (row?.status === 'claimed') {
      row.status = 'applied';
      row.applied_at = new Date(now).toISOString();
    }
  });
  return result;
}

if (cmd === 'act') {
  try {
    const id = normalizeTicketId(argv[1], epicBinding?.phase);
    const result = await act(id, valueFlag('action'));
    console.log(JSON.stringify(result, null, 2));
    return;
  } catch (error) {
    fail(error.code === 'ETIMEDOUT' ? error.message : error.stderr?.trim() || error.message, 3);
  }
}

if (cmd === 'legacy-retarget') {
  try { legacyRetarget(); } catch (error) { fail(error.message, 3); }
  process.exit(0);
}

if (cmd === 'merge') {
  const target = argv[1];
  let ids;
  if (target === '--all' || argv.includes('--all')) {
    // Nothing to select from when the policy is unknown — and asking `duty` for
    // the merge bucket would be composing that selection out of defaults the
    // file may well have forbidden. The refusal is reported below instead of
    // being reported as an empty board, because `results: []` reads as "nothing
    // is mergeable right now", which is the silent success D2 exists to forbid.
    ids = CFG_VALID ? dutyItems().filter((i) => i.action === 'merge').map((i) => i.ticket) : [];
  } else if (target && !target.startsWith('--')) {
    ids = [epicBinding ? normalizeTicketId(target, epicBinding.phase) : target];
  } else {
    fail('usage: sentinel.cjs merge <ticket|--all> [--dry-run] [--json]', 2);
  }

  const results = [];
  for (const id of ids) results.push(await mergeOne(id));
  if (epicView && CFG_VALID && (target === '--all' || argv.includes('--all'))) {
    for (const id of OWNED) {
      if (!selected(id) || ids.includes(id)
          || !['pr-open', 'merged'].includes(state[id]?.status) && !handoffOf(id)) continue;
      const result = await mergeOne(id, true);
      if (result) results.push(result);
    }
  }
  if (asJson) {
    process.stdout.write(JSON.stringify({
      auto_merge: AUTO_MERGE ? 'epic' : 'off',
      ...(CFG_VALID ? {} : { config_valid: false, config_error: CFG_ERROR, refusal: CONFIG_REFUSAL }),
      results,
    }, null, 2) + '\n');
  } else if (!CFG_VALID && !results.length) {
    console.log(`sentinel merge: refused — ${CONFIG_REFUSAL}`);
  } else if (!results.length) {
    console.log('sentinel merge: nothing is mergeable right now');
  } else {
    for (const r of results) {
      if (r.merged) {
        const action = r.handoff ? 'verified merge of' : 'merged';
        console.log(`${action} ${r.ticket} PR #${r.pr} → ${r.base}${r.handoff ? '' : ' (squash)'}${r.checks_note ? ` [${r.checks_note}]` : ''}`);
        for (const rt of r.retargeted) {
          console.log(`  retargeted ${rt.ticket} PR #${rt.pr} onto ${rt.base}${rt.ok ? '' : ` — FAILED: ${rt.error}`}`);
        }
        for (const repair of r.cascade || []) {
          if (repair.action === 'wait-ci') console.log(`  repaired ${repair.ticket} at ${repair.head} — waiting for CI`);
          else if (repair.status === 'held') console.log(`  repair held for ${repair.ticket} — ${repair.reason}`);
        }
        // In the same breath as the merge, and NAMED: a merged ticket whose work
        // is not in its epic is the invariant PR #52 broke while every board
        // read healthy. The unknown is printed too — silence about an assertion
        // that did not run is what made the class invisible in the first place.
        const rc = r.reachability || {};
        if (rc.ok === false) {
          console.log(`  ⚠ ALARM: ${r.ticket}'s work is NOT in ${rc.epic} — ${rc.why}`);
          for (const u of rc.unreachable || []) console.log(`      ${u.path} — ${u.why} (declared as ${u.declared_by})`);
          console.log(`      merge ${r.base} into ${rc.epic} (a merge, never a rebase) and re-check; recorded as epic_unreachable in the journal`);
        } else if (rc.ok === true) {
          console.log(`  epic reachability: ${rc.why}`);
        } else if (rc.why) {
          console.log(`  epic reachability UNKNOWN: ${rc.why}`);
        }
      } else if (r.would_merge) {
        console.log(`would merge ${r.ticket} PR #${r.pr} → ${r.base} (dry run)`);
      } else {
        console.log(`refused ${r.ticket}${r.pr ? ` PR #${r.pr}` : ''}: ${r.blockers.join('; ')}`);
      }
    }
  }
  // A refusal is data, not a crash: the guard keeps working on the other PRs.
  process.exit(0);
}

// ── report: what the sentinel did and what it hands back ────────────────────
const since = valueFlag('since');
function mergedByGuard() {
  if (!fs.existsSync(JOURNAL)) return [];
  const floor = since ? Date.parse(since) : null;
  const out = [];
  for (const line of fs.readFileSync(JOURNAL, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.event !== 'merge' && !(epicView && rec.event === 'merge_handoff')) continue;
    if (floor && Date.parse(rec.ts) < floor) continue;
    if (!selected(rec.ticket) || epicView && (duty.handoffs[rec.ticket]?.status !== 'verified'
        || duty.handoffs[rec.ticket].intentId !== rec.intent_id)) continue;
    out.push(rec);
  }
  return out;
}

const duty = dutySummary();
const merges = mergedByGuard();
const epicsTouched = [...new Set(Object.entries(state).filter(([id, s]) => selected(id) && s.epic).map(([, s]) => s.epic))];

if (asJson) {
  process.stdout.write(JSON.stringify({ ...duty, merged: merges, epics: epicsTouched }, null, 2) + '\n');
  process.exit(0);
}

console.log('## Sentinel report');
console.log(`merged into the stack: ${merges.length ? merges.map((m) => `${m.ticket} (PR #${m.pr} → ${m.base})`).join(', ') : 'none'}`);
for (const line of formatDuty(duty)) console.log(line);
const human = duty.items.filter((i) => i.action === 'human' || i.action === 'human-merge');
if (human.length) {
  console.log('needs a human:');
  for (const i of human) console.log(`  ${i.ticket} PR #${i.pr} — ${i.why}`);
}
if (epicsTouched.length) {
  console.log(`epic branch(es) receiving this work: ${epicsTouched.join(', ')} — the epic → integration PR stays a human merge`);
}
process.exit(0);

}

if (require.main === module) main().catch(error => {
  console.error(`sentinel: ${error.message}`);
  process.exitCode = 3;
});
