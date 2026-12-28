#!/usr/bin/env node
'use strict';

// Cold-start resync: rebuild .planning/graph/delivery-state.json|yaml from the
// ACTUAL GitHub state (gh CLI). The local state file is a cache; GitHub is the
// source of truth. Idempotent — safe to run at every /shipyard:deliver start.
//
// Ticket status model:
//   merged   — a PR for the ticket branch is merged
//   pr-open  — PR exists and is open (checks/review detail attached)
//   branched — branch exists on remote but no PR yet (still actionable: the PR
//              step has to be finished, so `ready` is computed for it too)
//   pending  — no PR and no branch on the remote yet
//
// Integration modes (`.planning/config.json` → pipeline.integration_mode):
//   epic-stacked (default) — one epic branch per phase; root tickets PR into
//     the epic, dependent tickets cascade (PR into the primary parent branch)
//     WITHOUT waiting for a merge. A same-phase parent is enough at `branched`.
//     A CROSS-phase parent cannot cascade — it only counts once its own phase's
//     epic has landed on the default branch.
//   direct-to-main — legacy: dependents wait for parents to MERGE; base is main
//     (or the deepest unmerged dependency branch under stacking).
//
// `since` records when a ticket entered its status;
// transitions are appended to delivery-log.jsonl (pipeline-stats.cjs input).
//
// MULTI-REPO. A ticket may carry `repo: owner/name` (from `delivery.repo`) and
// live in another repository — a phase spanning a backend and a frontend repo is
// normal. Every GitHub query is therefore scoped to the ticket's OWN repo. When
// it wasn't, a ticket whose PR was merged in the sibling repo read as `pending`
// forever, its dependents stayed blocked, and the conveyor ran out of visible
// work while a third of the graph was deliverable. Consequences of the boundary:
//   - branches do not cascade across repos → a cross-repo parent must MERGE;
//   - the epic branch name is per phase, but it EXISTS per repo, each with its
//     own integration PR into its own default branch.
//
// Besides the board this writes `.planning/graph/delivery-front.json` and prints
// `fixpoint: YES|NO` (front.cjs) — the run's stop condition as code, not prose.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  deadlineError, diagnostic, isScopedChild, remainingDeadlineMs, runBounded, runScoped,
  timeoutFromEnv, withDeadlineLock,
} = require(path.join(__dirname, 'command-runner.cjs'));
const {
  matchPositiveTicketPr, hasPriorPrIdentity, sameRepo, unverifiedPrNumber, validOid, verifiesPriorLandedPr,
} = require(path.join(__dirname, 'ticket-pr-match.cjs'));
const { readLedger, STORE_NAME: PR_LEDGER_STORE } = require(path.join(__dirname, 'pr-ledger.cjs'));
const { loadConfig } = require(path.join(__dirname, 'pipeline-config.cjs'));
const { reviewFreshness } = require(path.join(__dirname, 'reviewers.cjs'));
const { computeFront, formatFront, ciEstimates, epicKey, agentsInFlight, graphEpicRecords,
  authenticateEpicObserver, dependencyDigest, readEpicView, ownedWithinScope, parseScope, boardHolds, scopeWithRepairs } = require('./front.cjs');
const { projectPhaseDependencies, normalizeTicketId, samePhase } = require('./phase-dependencies.cjs');
const { createGraphRunStore, digest } = require('./run-store.cjs');
const { readPublishedUnlocked, candidateRevisions, publicationHead,
  matchesPublicationHead } = require('./wait-events.cjs');
const { activeDrift } = require(path.join(__dirname, 'drift-record.cjs'));
// The park RECORDS, never the flat `activeEscalations` view: the board's lifting
// sentence is chosen from the park's KIND, and the flat map keeps the kind only
// as a text prefix. front.cjs's CLI and dispatch-record's refreshFront already
// read it this way; this file was the last caller that did not.
const { activeParks, fingerprint: escalationFingerprint } = require(path.join(__dirname, 'escalation-record.cjs'));
// "An agent is holding this one" — the third durable fact GitHub cannot know, and
// the one this writer used to drop. See the comment at DISPATCHED below.
const { activeDispatches } = require(path.join(__dirname, 'dispatch-record.cjs'));
// Tracker eligibility is observed by the orchestrating loop, never here. This
// reader only consumes the generation-bound local cache, so state-sync keeps its
// GitHub tick free of tracker calls and its state lock free of external I/O.
const {
  activeTrackersForPublishLocked, metadataIdentity,
} = require(path.join(__dirname, 'tracker-record.cjs'));
const { writeAtomic, lockDirFor, epicProcessLockDir } = require(path.join(__dirname, 'lock.cjs'));
const { classify, isGreen, unavailableNote, withoutPdfReview, CHECK_FIELDS } = require(path.join(__dirname, 'check-state.cjs'));
const { resolveAndPersistRepository } = require(path.join(__dirname, 'repo-resolve.cjs'));
// The trailer's parser lives with its writer (gate-trailer.cjs), because a
// verdict the board and the guard must agree on cannot be held by three copies.
const { readGate, parseGate, gateFromStatus, STATUS_CONTEXT } = require(path.join(__dirname, 'gate-trailer.cjs'));
const { nonPrimaryParents, cascadeCarrier } = require(path.join(__dirname, 'diamond-parents.cjs'));
const { retiredEpicProof, retiredEpicBase } = require(path.join(__dirname, 'ticket-base.cjs'));
const { readCapacitySnapshot } = require(path.join(__dirname, 'capacity-lease.cjs'));

function currentReviewAdmission(input) {
  return require('./gate-trailer.cjs').verifyCurrentReviews(input);
}

const SYNC_DEADLINE_ENV = 'SHIPYARD_STATE_SYNC_DEADLINE_MS';

function syncOwner(graphDir, argv) {
  const at = argv.indexOf('--epic-binding');
  const inherited = process.env.SHIPYARD_EPIC_BINDING;
  if (at === -1 && !inherited) return null;
  const owner = authenticateEpicObserver(graphDir, at === -1 ? inherited : argv[at + 1]);
  if (at !== -1 && inherited) {
    const other = authenticateEpicObserver(graphDir, inherited);
    if (owner.phase !== other.phase || owner.lease_id !== other.lease_id) throw new Error('conflicting epic bindings');
  }
  return owner;
}

async function runScopedStateSync(graphDir, argv, deadline) {
  const cwd = path.resolve(graphDir, '..', '..');
  const owner = syncOwner(graphDir, argv);
  const result = await runScoped(process.execPath, [__filename, ...argv], {
    cwd,
    deadline,
    guardDir: owner ? epicProcessLockDir(owner.graph_dir, owner.phase) : lockDirFor(cwd),
    captureProgress: true,
    env: { ...process.env, [SYNC_DEADLINE_ENV]: String(deadline) },
  });
  let stage = 'refresh';
  let publication = null;
  let timedOut = result.timedOut;
  const metrics = {};
  for (const line of result.progress.split('\n').slice(0, -1)) {
    const progress = JSON.parse(line);
    stage = progress.stage;
    publication = progress.publication ?? publication;
    timedOut ||= progress.timed_out === true;
    Object.assign(metrics, progress.metrics);
  }
  const ok = result.quiescent && !result.error && result.status === 0;
  if (!ok && !publication && stage === 'publication' && result.quiescent && result.group && Date.now() < deadline) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state-meta.json'), 'utf8'));
      const canonical = fs.realpathSync(graphDir);
      const needsAnchor = Boolean(meta.observation_projection?.admission) || fs.existsSync(path.join(canonical, 'runs'));
      const anchored = !needsAnchor || matchesPublicationHead(canonical, createGraphRunStore(canonical).readPublicationHead());
      if (meta.pid === result.group && meta.by === 'state-sync' && anchored) {
        publication = 'committed';
      }
    } catch { publication = null; }
  }
  return { ...result, ok, timedOut, stage, publication, metrics,
    projectionLag: !ok && (stage === 'projection' || publication === 'committed' && stage === 'publication') };
}

module.exports = Object.freeze({ currentReviewAdmission, runScopedStateSync });

function syncState(argv, graphSelection, wallDeadline) {
const workDeadline = wallDeadline - 125;
let stage = 'refresh';
let remoteCalls = 0;
let overrun;
function progress(nextStage, fields = {}) {
  stage = nextStage;
  if (Number.isFinite(wallDeadline)) {
    fs.writeSync(3, JSON.stringify({ stage, ...fields }) + '\n');
  }
}

function requireBudget(limit = Infinity) {
  const remaining = remainingDeadlineMs(workDeadline, limit);
  if (overrun || !remaining) {
    progress(overrun || stage, { timed_out: true });
    throw deadlineError(overrun || stage);
  }
  return remaining;
}

function stateLock(dir, name, fn, options) {
  try {
    requireBudget();
    return withDeadlineLock(dir, name, workDeadline, fn, options);
  } catch (error) {
    if (error.code === 'ETIMEDOUT') progress(stage, { timed_out: true });
    throw error;
  }
}

const GH_TIMEOUT_MS = timeoutFromEnv('SHIPYARD_GH_TIMEOUT_MS', 60_000, 5 * 60_000);
const PROJECTION_TIMEOUT_MS = timeoutFromEnv('SHIPYARD_GSD_SYNC_TIMEOUT_MS', 120_000, 10 * 60_000);
const GRAPH_DIR = fs.realpathSync(graphSelection.dir);
const ROOT = path.resolve(GRAPH_DIR, '..', '..');
const GH_CWD = graphSelection.how === 'flag' ? ROOT : process.cwd();
const TICKETS = path.join(GRAPH_DIR, 'tickets.json');
const STATE = path.join(GRAPH_DIR, 'delivery-state.json');
const FRONT = path.join(GRAPH_DIR, 'delivery-front.json');
const JOURNAL = path.join(GRAPH_DIR, 'delivery-log.jsonl');
// The snapshot's own identity — WHEN its facts were observed, and which
// generation of the board they produced. Its own file, and that is not a
// preference: `delivery-state.json` is a bare `{ticket-id: entry}` map with no
// top level that is not a ticket, and `front.cjs` iterates those keys without
// filtering against tickets.json — so metadata parked in there becomes a phantom
// ticket in the buckets the stop gate reads. `delivery-front.json` cannot hold it
// either: `dispatch-record.cjs refreshFront` rewrites that file from a fixed list
// of keys, so anything else on it is dropped by the next `mark`. This file has
// exactly one writer (this script, inside the `state` lock), which is what a
// compare-and-swap subject has to have. The front gets an advisory copy for
// readers; THIS is the authority.
const META = path.join(GRAPH_DIR, 'delivery-state-meta.json');
const GSD_SYNC = path.join(__dirname, 'gsd-sync.cjs');
const PUBLISH_SCHEMA_VERSION = 1;
const FAIL_AFTER_PUBLISH = process.env.SHIPYARD_STATE_SYNC_FAIL_AFTER || null;
const CAPACITY_STORE = process.env.SHIPYARD_CAPACITY_STORE || null;
const CAPACITY_PROVIDER = process.env.SHIPYARD_CAPACITY_PROVIDER || null;
const CAPACITY_ACCOUNT_SCOPE = process.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE
  || process.env.SHIPYARD_ACCOUNT_SCOPE || null;

// Test-only crash points for the publication boundary. Throwing from inside the
// nested locks still releases them, while leaving the already-replaced payload
// behind exactly where a killed process would; the next full sync must repair it.
function failAfterPublish(point) {
  if (FAIL_AFTER_PUBLISH === point) {
    throw new Error(`injected state-sync publication failure after ${point}`);
  }
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// This projection is the observation identity consumed by wait-events.cjs. It
// intentionally excludes URLs, status clocks, journal timestamps and dispatch
// overlays: those facts may change without a new CI/review observation.
function observationProjection(state) {
  const tickets = {};
  for (const id of Object.keys(state).sort()) {
    const s = state[id] || {};
    const projected = {
      status: s.status || null,
      repository: s.repo || null,
      pr: s.pr === undefined ? null : s.pr,
      head: s.head_sha || null,
      draft: s.draft === true,
      base: s.pr_base || s.base || null,
      merge_state: s.merge_state || null,
      review_decision: s.review_decision || null,
      checks: s.checks ? {
        total: Number(s.checks.total || 0),
        pending: Number(s.checks.pending || 0),
        failing: Number(s.checks.failing || 0),
        none_reported: s.checks.none_reported === true,
        unavailable: s.checks.unavailable === true,
      } : null,
    };
    if (Object.prototype.hasOwnProperty.call(s, 'review_fresh')) {
      projected.author = s.author || null;
      projected.approved_reviews = Array.isArray(s.approved_reviews) ? s.approved_reviews : [];
      projected.review_fresh = s.review_fresh === true;
    }
    tickets[id] = projected;
  }
  return { tickets };
}

// Tickets the RUN parked (an agent returned `escalate`, attempts > max). GitHub
// cannot know this, and a front that keeps re-offering an escalated PR is an
// infinite babysit loop — so the caller passes them in.
const FULL_SYNC = argv.includes('--full');
const parkedArg = argv.indexOf('--parked');
const requestedParks = parkedArg === -1
  ? []
  : String(argv[parkedArg + 1] || '').split(',').map((s) => s.trim()).filter(Boolean);
const scopeArg = argv.indexOf('--scope');
const scopeTickets = scopeArg === -1 ? null : parseScope(argv[scopeArg + 1]);

// `reviewDecision` is deliberately NOT here. It is the single most expensive
// field in `gh pr list` — on a monorepo the same 1000 rows cost 41s with it and
// 7s without — and it is only ever read for OPEN PRs. So the bulk window skips
// it and a second, open-only pass fills it in (a handful of rows, ~1s). state-sync
// runs on every babysit round, so its wall time is the conveyor's tick rate.
const PR_FIELDS = 'number,state,isDraft,headRefName,headRefOid,baseRefName,baseRefOid,mergedAt,createdAt,url,title,isCrossRepository';
const FULL_PR_FIELDS = `${PR_FIELDS},mergeCommit`;
const PR_LOOKUP_FIELDS = `${PR_FIELDS},mergeCommit,reviewDecision,body,mergeStateStatus`;

function validMergeSha(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
}

function mergeShaOf(pr) {
  const commit = pr && pr.mergeCommit;
  const oid = commit && typeof commit === 'object' ? commit.oid : null;
  return validMergeSha(oid) ? oid : null;
}
// `headRefOid` is one scalar and carries none of the reviewDecision cost: it is
// the head the `gate_status:` trailer is bound to, so without it the board can
// read a conform verdict and not know it was rendered against a diff that has
// since been pushed over.
// `body` rides along in the open-only pass for the same reason as reviewDecision:
// it is only read for OPEN PRs (the `gate_status:` trailer the conform gate
// writes), and pulling bodies across the whole 1000-row window is expensive.
// `mergeStateStatus` rides the SAME open-only pass, and it is the fact
// `front.cjs`'s `baseMoved` reads: a green measured against a base that has since
// MOVED is not a green, so the board was offering exactly the merges
// `sentinel.cjs merge` refuses. The integrator found that predicate DEAD on the
// board (2026-09-07) for one reason — nothing wrote the field it reads. It is one
// scalar on a call that is already open-only and already asking for the two
// expensive fields, so it is paid where the answer is read and nowhere else;
// never add it to the bulk window above.
//
// `behind_by` — the mirror signal, and the reason neither alone suffices — IS now
// written, and this paragraph used to argue the opposite (ADR-007 D6). The
// reversal is measured, not reasoned:
//
//   * The refusal was a COST argument: one `gh api compare` per PR per round,
//     against a tick rate the conveyor is paid by. But this sync ALREADY makes
//     one call per open PR — `ghChecks(pr.number, repo)`, a `gh pr checks` inside
//     this same OPEN branch, unavoidable because CI state has no bulk field. So
//     the compare is one more call of a class the round already pays, not a new
//     class: it doubles the per-open-PR calls and changes nothing about the shape
//     of the round.
//   * The 41s-versus-7s measurement, which is the rule that still stands, is
//     about the BULK window — `reviewDecision` across 1000 rows of a monorepo,
//     open and closed alike. Nothing here touches that window, and nothing may.
//   * What the refusal cost instead: `front.cjs baseMoved` was reachable ONLY
//     where branch protection requires up-to-date branches. Everywhere else a
//     stale-but-conflict-free branch reports `CLEAN`, so the board offered
//     exactly the merges `sentinel.cjs merge` refuses — a green measured against
//     a merge base that no longer exists, once per parent that squashes into the
//     epic.
//
// It cannot ride the open-only `pr list` pass, and the wording matters because
// the plan for this ticket said it would: no `gh pr list` field carries a behind
// count. It is a separate call made in the same OPEN branch, beside
// `entry.merge_state`, and it is SKIPPED where GitHub has already answered
// (BEHIND/DIRTY) — the same order `sentinel.cjs baseCheck` uses, for the same
// reason: a second opinion buys nothing once there is a verdict.
// `SHIPYARD_TIME=1` prints the per-call timings if this ever regresses.
const REVIEW_FIELDS = 'number,reviewDecision,body,mergeStateStatus,author';

function fail(msg) {
  throw new Error(msg);
}

function runGh(args) {
  const timeoutMs = requireBudget(GH_TIMEOUT_MS);
  remoteCalls += 1;
  const result = runBounded('gh', args, {
    cwd: GH_CWD,
    timeoutMs,
    ...(Number.isFinite(wallDeadline) ? { killSignal: 'SIGKILL' } : {}),
  });
  if (Number.isFinite(wallDeadline) && result.timedOut) {
    overrun = stage;
    progress(stage, { timed_out: true, metrics: { refresh_remote_calls: remoteCalls } });
    throw deadlineError(stage);
  }
  requireBudget();
  return result;
}

// SHIPYARD_TIME=1 prints how long each gh call took. state-sync runs on every
// babysit round, so its wall time is the conveyor's tick rate — when it gets slow
// (a big sibling monorepo, a wide PR window) this is how you find out where.
const TIME = process.env.SHIPYARD_TIME === '1';
function gh(args, { tolerate = false } = {}) {
  const t0 = TIME ? process.hrtime.bigint() : null;
  const done = () => {
    if (TIME) process.stderr.write(`  ${Number(process.hrtime.bigint() - t0) / 1e9}s  gh ${args.slice(0, 4).join(' ')}\n`);
  };
  const result = runGh(args);
  if (!result.error && result.status === 0) {
    done();
    return result.stdout;
  }
  done();
  if (tolerate) return null;
  fail(`gh ${args.slice(0, 4).join(' ')} failed: ${diagnostic(result)}`);
}

// The tolerant helper above answers `null` and DROPS gh's own message, which is
// enough for every call whose failure means "park this and move on". It is not
// enough for a call whose failure has to reach the board wearing a reason a
// person can act on — the epic comparison below is the one such call, and
// "integration state unknown" with no cause named is a dead end. So it goes
// first line of stderr apart. One call per epic per sync (not per PR), so the
// conveyor's tick rate is untouched.
function ghTry(args) {
  const t0 = TIME ? process.hrtime.bigint() : null;
  const r = runGh(args);
  if (TIME) process.stderr.write(`  ${Number(process.hrtime.bigint() - t0) / 1e9}s  gh ${args.slice(0, 4).join(' ')}\n`);
  const why = (r.error || r.status !== 0) ? diagnostic(r) : '';
  return { status: r.error ? null : r.status, stdout: (r.stdout || '').trim(), stderr: why };
}

// `gh pr checks` reports CI state through its EXIT CODE (8 = some checks still
// pending, 1 = a check failed or the PR has no checks at all) while still
// printing the requested JSON on stdout. A non-zero exit is therefore DATA, not
// an error: reading it through the strict helper above made state-sync abort on
// exactly the red/pending PRs the babysit loop exists to service.
//
// But an answer that never arrived is a different fact again: gh itself failed
// (an old `gh` rejecting `bucket`, a 503, a rate limit, an expired token), and
// that is not "this PR has no checks" either. Collapsing the two into the same
// `{ rows: [] }` shape made `classify([])` read `none_reported: true, failing: 0,
// pending: 0` — the exact tally the merge gate treats as unblocked — off a call
// that never actually answered.
//
// THE SHAPE OF STDOUT DECIDES; the exit code is consulted only when stdout is
// silent. Three cases, and the middle one is the whole point:
//
//   parses to an array   trusted as-is, EMPTY OR NOT and whatever the exit code.
//                        A non-zero exit with valid JSON is the normal case
//                        above, not an error.
//   non-empty, not an    UNREADABLE, whatever the exit code. `gh` answered
//   array                something else — malformed JSON, an API error object, a
//                        notice contaminating stdout — and it exits 0 while
//                        doing so, so a `status === 0` test here reads a
//                        successful COMMAND as a readable ANSWER. This branch
//                        used to be a bare `if` after the parse attempt rather
//                        than an `else if`, so exit 0 manufactured `[]` locally;
//                        `sentinel.cjs` and `ci-wait.cjs` both had the `else if`
//                        and called the same `gh` answer unreadable, which left
//                        the board and the guard disagreeing (ADR-004 F02 names
//                        this cell "malformed JSON").
//   empty                only here does the status decide: 0 means gh succeeded
//                        and reported nothing — genuinely no checks — and
//                        anything else is unreadable.
//
// Unreadable hands `rows: null` to `check-state.cjs`, which reports it as the
// fourth state, `unavailable`. It used to hand over a synthetic
// `[{ bucket: 'unreadable' }]` row instead, to borrow `classify`'s fail-closed
// `pending`. That waited for the right reason and said the wrong thing — one
// pending check, on a PR where nothing was read — and it put the fact in two
// places at once: the row here and the flag there. The flag is the fact;
// `rows: null` is how it is spelled on the way in, and this function returns
// NOTHING else about it — `none`/`unavailable` were computed here too until the
// only caller stopped reading them, which is one more second home for a fact
// `classify` owns.
function ghChecks(prNumber, repo) {
  const args = ['pr', 'checks', String(prNumber), '--json', CHECK_FIELDS];
  if (repo) args.push('--repo', repo);
  const r = runGh(args);
  const stdout = (r.stdout || '').trim();
  let rows = null;
  if (!r.error && stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (Array.isArray(parsed)) rows = parsed;
    } catch { /* not JSON at all — `null` travels on to `classify` */ }
  } else if (r.status === 0) {
    rows = []; // gh succeeded and printed nothing — genuinely no checks
  }
  if (Array.isArray(rows)) return { rows };
  // The note is what reaches the board, the front's why-message and the merge
  // refusal, so it has to name the CAUSE — and it is derived by the module that
  // owns the provenance order, so the board and the guard cannot describe the
  // same `gh` answer differently.
  return { rows: null, note: unavailableNote(r) };
}

function epicPrChecks(prNumber, repo) {
  const { rows, note } = ghChecks(prNumber, repo);
  const c = classify(withoutPdfReview(rows));
  const out = {
    total: c.total, failing: c.failing, pending: c.pending,
    none_reported: c.none_reported, unavailable: c.unavailable,
  };
  if (note) out.note = note;
  return out;
}

// `valid` is the field a WRITER checks (ADR-004 D2): this script writes the board
// the loop acts on and prints the auto-merge policy the guard enforces, so an
// unparseable config must not reach either as the DEFAULTS. Absent is a different
// fact and keeps its old behaviour — the defaults are the right answer there.
const {
  config: cfg, warnings: cfgWarnings, valid: CFG_VALID, error: CFG_ERROR,
} = loadConfig(ROOT);

function sharedCapacityFor(dispatched) {
  if (!CFG_VALID || !CAPACITY_STORE || !CAPACITY_PROVIDER || !CAPACITY_ACCOUNT_SCOPE) return null;
  const max = Number(cfg.max_concurrent_agents);
  if (!Number.isSafeInteger(max) || max < 1) return null;
  return readCapacitySnapshot(CAPACITY_STORE, {
    provider: CAPACITY_PROVIDER,
    accountScope: CAPACITY_ACCOUNT_SCOPE,
    max,
    localActive: agentsInFlight(dispatched),
  });
}

if (!fs.existsSync(TICKETS)) fail('missing .planning/graph/tickets.json — run validate-graph first');
let graph;
try {
  graph = JSON.parse(fs.readFileSync(TICKETS, 'utf8'));
} catch (e) {
  fail(`.planning/graph/tickets.json is not valid JSON (${e.message}) — re-run validate-graph`);
}
function publicationEpics() {
  const local = graphEpicRecords(GRAPH_DIR);
  return local.filter(record => record.requested_mode || record.mode !== 'legacy' || record.restart?.stage === 'complete');
}
function dependencyOwners(records) {
  return digest(records.map(({ identity, membership, mode, owner, requested_mode }) =>
    [identity, membership, mode, owner.epoch, owner.lease_id, requested_mode ?? null]));
}
if (scopeTickets) {
  if (!scopeTickets.length) fail('--scope needs at least one ticket id');
  if (argv.includes('--epic-binding') || process.env.SHIPYARD_EPIC_BINDING) {
    fail('--scope does not combine with an epic binding');
  }
  const unknownScope = scopeTickets.filter(id => !(graph.tickets || {})[id]);
  if (unknownScope.length) fail(`--scope names ticket(s) not in the graph: ${unknownScope.join(', ')}`);
}
const publicationOwners = publicationEpics();
const epicBinding = syncOwner(GRAPH_DIR, argv);
const independent = new Set(publicationOwners.filter(record => record.mode === 'active'));
const projection = independent.size ? projectPhaseDependencies(graph.tickets || {}, independent) : null;
if (projection?.errors.length) fail(projection.errors.join('; '));
const tickets = projection?.tickets || graph.tickets || {};
const controllerTickets = new Set(publicationOwners.flatMap(record => record.membership.map(id => normalizeTicketId(id))));
let runParked = requestedParks.filter(id => !controllerTickets.has(normalizeTicketId(id)));
const epics = graph.epics || {};
if (!Object.keys(tickets).length) fail('tickets.json contains no tickets — re-run validate-graph');

let mode = cfg.integration_mode;

// epic-stacked needs the graph's epic metadata; a pre-epic tickets.json falls
// back to direct-to-main with a one-line notice (re-run decompose to enable it).
const haveEpicMeta = Object.keys(epics).length > 0 &&
  Object.values(tickets).every((t) => typeof t.epic === 'string');
let epicNotice = null;
if (mode === 'epic-stacked' && !haveEpicMeta) {
  mode = 'direct-to-main';
  epicNotice = 'graph has no epic metadata — re-run /shipyard:decompose (validate-graph) to enable epic-stacked; using direct-to-main this run';
}

let prev = {};
if (fs.existsSync(STATE)) {
  try { prev = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { prev = {}; }
}
let previousFront = {};
if (fs.existsSync(FRONT)) {
  try {
    const saved = JSON.parse(fs.readFileSync(FRONT, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) previousFront = saved;
  } catch { previousFront = {}; }
}
const nowIso = new Date().toISOString();
// When THIS run started READING GitHub — which is the only timestamp that can
// decide who gets to publish. Two syncs run concurrently by design (the main loop
// and the guard), each spending minutes in `gh` calls OUTSIDE the write lock, and
// the one that started earlier can easily finish later: it then holds valid,
// coherent, OLDER facts. Ordering by who reached the lock first is exactly how a
// board rolls backwards (audit F13), so the comparison is about the age of the
// FACTS. Kept separate from `nowIso` on purpose: `nowIso` stamps `since`, the
// journal transitions and the front's `generated_at`, and the smoke case that
// ages an observation window must move one of the two and not the other.
const OBSERVED_AT = process.env.SHIPYARD_STATE_OBSERVED_AT || nowIso;

const notices = [];

// state-sync is the delivery writer. Once it has published the delivery state
// and front, publish the native GSD read model from those same facts before the
// board is shown or the command returns. This closes the manual delivery path:
// it does not depend on a later GSD lifecycle hook that the conveyor never
// invokes, and it releases the state lock before gsd-sync takes it.
function publishGsdProjection() {
  if (cfg.gsd_sync === false) return { skipped: true };
  progress('projection');
  const timeoutMs = requireBudget(PROJECTION_TIMEOUT_MS);
  const result = runBounded(process.execPath, [GSD_SYNC, '--json', '--graph', GRAPH_DIR], {
    cwd: ROOT,
    env: { ...process.env, SHIPYARD_GRAPH_DIR: GRAPH_DIR,
      ...(Number.isFinite(wallDeadline) ? { [SYNC_DEADLINE_ENV]: String(wallDeadline) } : {}) },
    timeoutMs,
    ...(Number.isFinite(wallDeadline) ? { killSignal: 'SIGKILL' } : {}),
  });
  if (result.error) {
    progress('projection', { timed_out: result.timedOut });
    fail(`could not run gsd-sync.cjs: ${diagnostic(result)}`);
  }
  let payload;
  try {
    payload = JSON.parse((result.stdout || '').trim());
  } catch {
    fail(`gsd-sync.cjs returned non-JSON output: ${diagnostic(result)}`);
  }
  progress('projection', { metrics: payload.metrics, timed_out: payload.timed_out });
  requireBudget();
  if (result.status !== 0 || payload.ok !== true) {
    const blockers = payload.applicable === false
      ? 'gsd-sync reported that the delivery project is not applicable'
      : Array.isArray(payload.blockers) ? payload.blockers.join('; ')
        : (payload.error || result.stderr || 'unknown projection failure');
    fail(`gsd-sync finalization blocked: ${blockers}`);
  }
  return payload;
}

// The snapshot on disk, as it stands right now. Read INSIDE the lock and nowhere
// else — a read taken before queueing for the lock is precisely the stale input
// this guard exists to reject.
//
// A file that will not parse FAILS OPEN: no snapshot is known, so this run
// publishes as generation 1 and the comparison cannot refuse anything. Failing
// closed would be worse by a wide margin — one bad byte would wedge every sync on
// the project forever — but the reader has to be told, or a generation counter
// silently restarting at 1 reads as "the board was never published".
function readMeta() {
  if (!fs.existsSync(META)) return null;   // the ordinary first run: nothing to say
  try {
    const m = JSON.parse(fs.readFileSync(META, 'utf8'));
    if (m && typeof m === 'object') return m;
    notices.push(`${path.basename(META)} does not hold an object — publishing as generation 1; nothing older can be recognised this run`);
    return null;
  } catch (e) {
    notices.push(
      `${path.basename(META)} is unreadable (${e.message}) — publishing as generation 1. ` +
      'A concurrent sync that started before this one can no longer be recognised as newer; ' +
      'delete the file if a run was killed mid-write.'
    );
    return null;
  }
}

// GSD's `git.base_branch` is the project's integration branch — it is what
// /gsd-ship targets. Honour it over the repo's default branch: in a repo that
// integrates into `develop`, resolving from origin/HEAD alone cut every epic
// from main and pointed the integration PR at the wrong place.
const { resolveIntegrationBranch, architectureTarget } = require('./architecture-target.cjs');
function integrationBranch() {
  return { name: resolveIntegrationBranch({ projectRoot: ROOT, config: cfg,
    exec: (_exe, args) => gh(args, { tolerate: true }) }), from: cfg.gsd.base_branch ? 'git.base_branch' : 'repo default' };
}
const { name: DEFAULT_BRANCH, from: DEFAULT_BRANCH_SOURCE } = integrationBranch();

// ── per-repo GitHub snapshot ────────────────────────────────────────────────
// One bulk PR call per repository the graph touches (branch-agnostic — epic PRs
// and ticket PRs alike), plus that repo's branch list and default branch.
const repoOf = (t) => (t && t.repo) || null;
const REPO_IDS = [...new Set(Object.values(tickets).map(repoOf))];
if (!REPO_IDS.includes(null)) REPO_IDS.unshift(null); // the project's own repo is always present

const repoArg = (repo) => (repo ? ['--repo', repo] : []);
const apiBase = (repo) => (repo ? `repos/${repo}` : 'repos/{owner}/{repo}');
function readArchitectureGate(repo, sha, body) {
  if (!Number.isFinite(wallDeadline)) return readGate({ repo, sha, body, cwd: GH_CWD });
  if (!validMergeSha(sha)) return parseGate(body);
  const raw = gh(['api', `${apiBase(repo)}/commits/${sha.toLowerCase()}/statuses`], { tolerate: true });
  let rows;
  try { rows = JSON.parse(raw); } catch { return parseGate(body); }
  const newest = Array.isArray(rows) && rows.find(row => row?.context === STATUS_CONTEXT);
  return newest ? gateFromStatus(newest, sha.toLowerCase()) : parseGate(body);
}
let ownRepositorySlug;
function repositorySlug(repo) {
  if (repo) return repo;
  if (ownRepositorySlug !== undefined) return ownRepositorySlug;
  const raw = gh(['repo', 'view', '--json', 'owner,name'], { tolerate: true });
  if (typeof raw !== 'string') {
    ownRepositorySlug = null;
    return ownRepositorySlug;
  }
  try {
    const value = JSON.parse(raw);
    ownRepositorySlug = value.owner && value.owner.login && value.name
      ? `${value.owner.login}/${value.name}` : null;
  } catch {
    ownRepositorySlug = null;
  }
  return ownRepositorySlug;
}

// @contract: The front and live merge guard must make the same checkpoint decision.
// @contract: Query reviews only for an approved review checkpoint.
function reviewCheckpointObservation(pr, repo) {
  const entry = {
    author: pr.author && typeof pr.author.login === 'string' ? { login: pr.author.login } : null,
    approved_reviews: [],
    review_fresh: false,
    review_freshness_reason: null,
  };
  if (pr.reviewDecision !== 'APPROVED' || !pr.headRefOid || !pr.author || !pr.author.login) return entry;

  const slug = repositorySlug(repo);
  if (!slug) {
    entry.review_freshness_reason = 'repository identity could not be read';
    return entry;
  }
  const raw = gh(['api', `${apiBase(repo)}/pulls/${pr.number}/reviews`, '--paginate'], { tolerate: true });
  let reviews = null;
  let readable = false;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        reviews = parsed;
        readable = true;
      }
    } catch { /* @contract: A parse failure cannot count as a human approval. */ }
  }
  const freshness = reviewFreshness(pr, reviews, readable);
  entry.approved_reviews = Array.isArray(freshness.approved_reviews) ? freshness.approved_reviews : [];
  entry.review_fresh = freshness.review_fresh === true;
  entry.review_freshness_reason = freshness.review_freshness_reason || null;
  return entry;
}
const listingStats = { listedOpen: 0, lookedUp: 0, skippedLanded: 0 };

function validPr(pr) {
  return pr && typeof pr === 'object' && !Array.isArray(pr)
    && Number.isSafeInteger(pr.number) && pr.number > 0 && ['OPEN', 'CLOSED', 'MERGED'].includes(pr.state)
    && typeof pr.headRefName === 'string' && typeof pr.baseRefName === 'string' && typeof pr.title === 'string';
}

function parsePRList(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(validPr)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function loadRepo(repo) {
  const label = repo || 'this repo';
  // must NOT abort the sync: the rest of the graph is still deliverable, so the
  // repo is marked unavailable and its tickets are parked with that reason.
  const listed = gh(
    ['pr', 'list', ...repoArg(repo), '--state', FULL_SYNC ? 'all' : 'open', '--limit', String(cfg.pr_fetch_limit), '--json', FULL_SYNC ? FULL_PR_FIELDS : PR_FIELDS],
    { tolerate: !!repo || !FULL_SYNC }
  );
  if (repo && listed == null) {
    notices.push(`repo ${label} is not reachable through gh — its tickets are parked as external; check access or the delivery.repo slug`);
    return { repo, available: false, openListAvailable: false, prs: [], branches: new Set(), truncated: false, defaultBranch: null };
  }
  const parsedPrs = parsePRList(listed);
  const openListAvailable = parsedPrs !== null;
  if (listed == null) notices.push('the open PR listing for this repo was unavailable — falling back to per-ticket lookups');
  else if (!openListAvailable) notices.push(`the open PR listing for ${label} was malformed — falling back to per-ticket lookups`);
  const prs = parsedPrs || [];
  listingStats.listedOpen += prs.filter((p) => p.state === 'OPEN').length;
  const truncated = prs.length >= cfg.pr_fetch_limit;
  if (truncated) {
    notices.push(`the bulk PR listing for ${label} hit its limit (${cfg.pr_fetch_limit}) — falling back to per-ticket lookups for unmatched tickets (raise pipeline.pr_fetch_limit to avoid this)`);
  }
  // the open-only review pass (see PR_FIELDS): attach reviewDecision where it is
  // actually read, without paying for it across the whole window
  if (prs.some((p) => p.state === 'OPEN')) {
    const reviewRaw = gh(['pr', 'list', ...repoArg(repo), '--state', 'open', '--limit', String(cfg.pr_fetch_limit), '--json', REVIEW_FIELDS], { tolerate: true });
    let rows = [];
    try { rows = JSON.parse(reviewRaw || '[]'); } catch { rows = []; }
    const byNumber = new Map(rows.map((r) => [r.number, r]));
    for (const p of prs) {
      if (p.state === 'OPEN' && byNumber.has(p.number)) {
        const r = byNumber.get(p.number);
        p.reviewDecision = r.reviewDecision || null;
        p.body = r.body || '';
        p.mergeStateStatus = r.mergeStateStatus || null;
        p.author = r.author || null;
      }
    }
  }
  const branchesRaw = gh(['api', `${apiBase(repo)}/branches`, '--paginate', '--jq',
    publicationOwners.length ? '.[] | [.name, .commit.sha] | @tsv' : '.[].name'], { tolerate: !!repo });
  const branchesAvailable = typeof branchesRaw === 'string';
  const branchHeads = new Map((branchesAvailable ? branchesRaw : '').split('\n').filter(Boolean).map(line => line.split('\t')));
  const branches = new Set(branchHeads.keys());
  // git.base_branch is the PROJECT's integration branch, so it only applies to
  // the project's own repo; a sibling repo keeps its own default.
  const defaultBranch = repo
    ? resolveIntegrationBranch({ projectRoot: ROOT, repo, config: cfg, exec: (_exe, args) => gh(args, { tolerate: true }) })
    : DEFAULT_BRANCH;
  return { repo, available: true, openListAvailable, prs, branches, branchHeads, branchesAvailable, truncated, defaultBranch };
}

progress('github');
const repoData = new Map();
for (const r of REPO_IDS) repoData.set(r, loadRepo(r));

// Resolve each foreign repository once per cold start. The resolver owns the
// configured→discovered decision and atomically caches a successful discovery;
// keeping the result here prevents the readiness pass and the summary from
// making different decisions or asking twice. A failure is data for that repo,
// not a reason to abort the project's board.
const localResolutions = new Map();
for (const repo of REPO_IDS) {
  requireBudget();
  if (!repo) continue;
  try {
    localResolutions.set(repo, resolveAndPersistRepository({
      repo,
      config: cfg,
      configValid: CFG_VALID,
      projectRoot: ROOT,
    }));
  } catch (error) {
    localResolutions.set(repo, {
      ticket: null,
      repo,
      resolution: 'resolver-error',
      executable: false,
      configured_path: null,
      repository_root: null,
      reason: `repository resolver failed for ${repo}: ${error.message}`,
      discovery_status: 'error',
      candidates: [],
      searched_roots: [],
      park_reason: `repository resolver failed for ${repo}: ${error.message}`,
    });
  }
}

function prsForBranchResult(repo, branch) {
  const out = gh(['pr', 'list', ...repoArg(repo), '--state', 'all', '--head', branch, '--limit', '50', '--json', PR_LOOKUP_FIELDS], { tolerate: true });
  const parsed = parsePRList(out);
  return {
    available: parsed !== null,
    prs: parsed || [],
    truncated: parsed !== null && parsed.length >= 50,
  };
}

function prsForBranch(repo, branch) {
  return prsForBranchResult(repo, branch).prs;
}

function prForNumber(repo, number) {
  const out = gh(['pr', 'view', String(number), ...repoArg(repo), '--json', PR_LOOKUP_FIELDS], { tolerate: true });
  if (!out) return [];
  try {
    const pr = JSON.parse(out);
    return validPr(pr) && pr.number === number ? [pr] : [];
  } catch { return []; }
}

function immutableLandedSnapshot(ticket, before, integrationBranch) {
  if (mode !== 'epic-stacked' || !before || before.status !== 'merged'
      || !Number.isSafeInteger(before.pr) || !validMergeSha(before.merge_sha)
      || before.merged_into !== ticket.epic) return false;
  const phase = String(ticket.phase ?? '');
  const epic = epics[phase];
  if (!epic || epic.branch !== ticket.epic) return false;
  const proof = before.epic_pr;
  return !!(proof && Number.isSafeInteger(proof.number) && proof.branch === ticket.epic
    && proof.state === 'MERGED' && proof.base === integrationBranch && proof.landed === true);
}

function isImmutableLandedTicket(ticket, before, recorded, repo, integrationBranch) {
  if (!immutableLandedSnapshot(ticket, before, integrationBranch)
      || !recorded || recorded.number !== before.pr
      || (before.recorded_pr !== undefined && recorded.number !== before.recorded_pr)
      || !sameRepo(recorded.repo, repo)) return false;
  return before.branch === ticket.branch && recorded.head === (before.pr_branch || before.branch);
}

function hasOpenTicketPr(ticketId, prs, epicBranch) {
  const escaped = String(ticketId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const marker = new RegExp(`(^|[^\\w-])${escaped}([^\\w-]|$)`);
  return prs.some((pr) => pr.state === 'OPEN' && pr.headRefName !== epicBranch
    && (String(pr.headRefName || '').startsWith(`ticket/${ticketId}-`) || marker.test(pr.title || '')));
}

// @contract: with no known PR, a pushed branch with nothing beyond its base holds no work to protect.
function emptyBranch(repo, ticket, branches, integrationBranch) {
  const base = [ticket.pr_base, ticket.epic].find((branch) => branches.has(branch)) || integrationBranch;
  const compared = ghTry(['api', `${apiBase(repo)}/compare/${base}...${ticket.branch}`, '--jq', '.ahead_by']);
  return compared.status === 0 && compared.stdout.trim() === '0';
}

function epicRecut(repo, mergeSha, branch) {
  const compared = ghTry(['api', `${apiBase(repo)}/compare/${mergeSha}...${branch}`, '--jq', '.status']);
  return compared.status === 0 ? ['ahead', 'identical'].includes(compared.stdout.trim()) : null;
}

function previousEpicProof(phase, repo, branch) {
  const candidates = Object.entries(tickets)
    .filter(([, ticket]) => String(ticket.phase) === String(phase) && repoOf(ticket) === repo && ticket.epic === branch)
    .flatMap(([id]) => (prev[id] ? [prev[id].epic_pr, prev[id].epic_retired] : []))
    .filter((proof) => proof && Number.isSafeInteger(proof.number) && proof.branch === branch);
  const rowProof = candidates.find((proof) => proof.state === 'MERGED' && validMergeSha(proof.merge_sha))
    || candidates.find((proof) => proof.state === 'MERGED') || candidates[0];
  if (rowProof) return rowProof;
  const front = previousFront.epics && previousFront.epics[epicKey(phase, repo)];
  const pr = front && front.pr;
  const frontMergeSha = mergeShaOf(pr);
  return pr && Number.isSafeInteger(pr.number) && front.branch === branch
    ? {
      number: pr.number,
      branch,
      state: pr.state,
      base: pr.baseRefName || front.base,
      landed: front.landed === true,
      ...(frontMergeSha ? { merge_sha: frontMergeSha } : {}),
    }
    : null;
}

const prLedger = readLedger(GRAPH_DIR);
const recoveredBindings = new Map();
const state = {};
const skippedLanded = new Set();
for (const [id, t] of Object.entries(tickets)) {
  requireBudget();
  const repo = repoOf(t);
  const rd = repoData.get(repo);
  const prs = rd.prs;
  const remoteBranches = rd.branches;
  const before = prev[id];
  const recorded = prLedger.entries[id];
  const repository = rd.available ? repositorySlug(repo) : null;
  const integrationBranch = rd.defaultBranch || DEFAULT_BRANCH;
  const priorIdentity = hasPriorPrIdentity(before, id, repo, repository);
  const priorLanded = priorIdentity && immutableLandedSnapshot(t, before, integrationBranch);
  const priorVerified = priorIdentity && before.pr_binding && (before.status === 'pr-open'
    || (before.status === 'merged' && validMergeSha(before.merge_sha) && before.merged_into));
  const mayRecover = Boolean(priorLanded || priorVerified);
  const openEpicPr = prs.some((candidate) => candidate.state === 'OPEN' && candidate.headRefName === t.epic);
  const openTicketPr = hasOpenTicketPr(id, prs, t.epic);
  const canonicalWork = remoteBranches.has(t.branch) || !rd.branchesAvailable;
  const mayUseLanding = (match) => match && (match.pr.state === 'OPEN'
    || (!openTicketPr && (match.pr.headRefName === t.branch || !canonicalWork)));
  const matchOptions = { id, ticket: t, repo, repository, recorded, previous: before, allowHistorical: mayRecover };
  let headPrs = [];
  let numberPrs = [];
  const choose = () => {
    const selected = matchPositiveTicketPr({ ...matchOptions, prs, headPrs, numberPrs });
    if (mayUseLanding(selected)) return selected;
    const exact = matchPositiveTicketPr({ ticket: t, repo, repository, prs, headPrs });
    return mayUseLanding(exact) ? exact : null;
  };
  let match = rd.available ? choose() : null;
  let branchLookupAttempted = false;
  let branchLookupComplete = false;
  function lookupCanonicalHead() {
    branchLookupAttempted = true;
    listingStats.lookedUp += 1;
    const branchLookup = prsForBranchResult(repo, t.branch);
    headPrs = branchLookup.prs;
    branchLookupComplete = branchLookup.available && !branchLookup.truncated;
  }
  const completeOpenListing = rd.openListAvailable && !rd.truncated;
  if (!match && rd.available && !FULL_SYNC && rd.truncated) {
    lookupCanonicalHead();
    match = choose();
  }
  if (!FULL_SYNC && !match && rd.available && completeOpenListing && !openEpicPr && rd.branchesAvailable
      && !openTicketPr && (!canonicalWork || before?.pr_branch === undefined)
      && priorIdentity
      && isImmutableLandedTicket(t, before, recorded, repo, integrationBranch)) {
    const cached = { ...before };
    if (!validOid(cached.head_sha)) delete cached.head_sha;
    if (controllerTickets.has(id) && repository && (!cached.head_sha || !cached.pr_binding)) {
      listingStats.lookedUp += 1;
      const observed = matchPositiveTicketPr({ ...matchOptions, prs, numberPrs: prForNumber(repo, recorded.number) });
      const pr = observed?.pr;
      if (verifiesPriorLandedPr(before, pr) && validOid(pr.headRefOid)) {
        cached.head_sha = pr.headRefOid;
        if (!cached.pr_binding) {
          cached.pr_binding = { ticket: id, repo: repository, number: pr.number, branch: pr.headRefName };
          cached.matched_by = observed.matchedBy;
        }
      }
    }
    state[id] = cached;
    skippedLanded.add(id);
    listingStats.skippedLanded += 1;
    continue;
  }
  const lookupNumber = recorded?.number ?? (mayRecover && completeOpenListing && rd.branchesAvailable
    ? before.pr : null);
  const lookupHead = recorded?.head ?? (before?.pr_branch || before?.branch);
  if (!match && rd.available && !openTicketPr && Number.isSafeInteger(lookupNumber)
      && lookupNumber > 0 && (!recorded || sameRepo(recorded.repo, repo))
      && (!canonicalWork || lookupHead === t.branch)) {
    listingStats.lookedUp += 1;
    numberPrs = prForNumber(repo, lookupNumber);
    match = choose();
  }
  const needsOpenCheck = !completeOpenListing && match
    && (match.pr.state !== 'OPEN' || match.pr.headRefName !== t.branch);
  if (rd.available && !branchLookupAttempted && (needsOpenCheck || (!match && (!FULL_SYNC
      || rd.truncated || recorded)))) {
    lookupCanonicalHead();
    match = choose();
  }
  if (match && !completeOpenListing && !branchLookupComplete
      && (match.pr.state !== 'OPEN' || match.pr.headRefName !== t.branch)) match = null;
  if ((match?.matchedBy === 'previous-merged' || match?.matchedBy === 'previous-open') && !recorded) {
    recoveredBindings.set(id, { number: match.pr.number, head: match.pr.headRefName, repo, created_at: nowIso });
  }
  const pr = match ? match.pr : null;
  /** @type {Record<string, any>} */
  const entry = { branch: t.branch, pr: pr ? pr.number : null, status: 'pending' };
  if (repo) {
    entry.repo = repo;
    const local = localResolutions.get(repo);
    if (local) {
      entry.repo_resolution = {
        resolution: local.resolution,
        executable: local.executable === true,
        repository_root: local.repository_root || null,
        reason: local.reason || null,
      };
    }
  }
  const weakNumber = unverifiedPrNumber(before);
  if (weakNumber && !(match?.matchedBy === 'head' && pr.number === weakNumber)) entry.unverified_pr = weakNumber;
  if (pr) {
    if (recoveredBindings.has(id)
        || (recorded?.number === pr.number && recorded.head === pr.headRefName && sameRepo(recorded.repo, repo))) {
      entry.recorded_pr = pr.number;
    }
    entry.matched_by = match.matchedBy;
    if (pr.headRefName !== t.branch) entry.pr_branch = pr.headRefName;
    if (repository) entry.pr_binding = { ticket: id, repo: repository, number: pr.number, branch: pr.headRefName };
    if (pr.state === 'MERGED') {
      entry.status = 'merged';
      entry.url = pr.url;
      if (validOid(pr.headRefOid)) entry.head_sha = pr.headRefOid;
      const prior = prev[id];
      const mergeSha = mergeShaOf(pr)
        || (priorIdentity && prior.status === 'merged' && prior.pr === pr.number
          && (prior.pr_branch || prior.branch) === pr.headRefName && prior.merged_into === pr.baseRefName
          && validMergeSha(prior.merge_sha)
          ? prior.merge_sha : null);
      if (mergeSha) entry.merge_sha = mergeSha;
      if (pr.mergedAt) entry.merged_at = pr.mergedAt;
      if (mode === 'epic-stacked') entry.merged_into = pr.baseRefName;
    } else if (pr.state === 'OPEN') {
      entry.status = 'pr-open';
      entry.draft = pr.isDraft;
      entry.review_decision = pr.reviewDecision || null;
      entry.url = pr.url;
      entry.pr_base = pr.baseRefName;
      entry.pr_created_at = pr.createdAt;
      // The head the verdict must be ABOUT, recorded beside the verdict itself:
      // `gateConform(gate, head_sha)` is absent when they disagree, so a push
      // after arch-review re-owes the verdict instead of inheriting it.
      entry.head_sha = pr.headRefOid || null;
      entry.pr_base_sha = pr.baseRefOid || null;
      entry.integration_branch = repoData.get(repo)?.defaultBranch;
      entry.architecture = architectureTarget({ base: pr.baseRefName, integrationBranch: entry.integration_branch });
      if (entry.architecture.required) {
        try {
          const admitted = (!repo || localResolutions.get(repo)?.executable) ? currentReviewAdmission({
            worktreePath: ROOT, repo, graphDir: GRAPH_DIR, pr: pr.number,
            getPullRequest: () => prForNumber(repo, pr.number).find(candidate => candidate.number === pr.number),
          }) : null;
          if (admitted && (admitted.architecture.head !== pr.headRefOid || admitted.architecture.base_commit !== pr.baseRefOid))
            throw new Error('current review subject differs from the synchronization observation');
          entry.authenticated_architecture = admitted?.architecture.verdict || null;
        } catch {
          entry.authenticated_architecture = null;
        }
      } else {
        delete entry.authenticated_architecture;
      }
      if (t.human_checkpoint === true && t.checkpoint === 'review') {
        Object.assign(entry, reviewCheckpointObservation(pr, repo));
      }
      // GitHub's own verdict on whether this branch can still land where it
      // points, recorded under the name both readers use (`sentinel.cjs`'s
      // `settlement` reads the identical field off its own PR view). BEHIND and
      // DIRTY are what `front.cjs baseMoved` acts on; UNKNOWN — which GitHub
      // returns while it computes mergeability — is neither, and falls through to
      // the work, because "we could not tell" must never park a PR.
      entry.merge_state = pr.mergeStateStatus || null;
      // The MIRROR of that verdict, and the only witness where the repo has not
      // been hardened (see REVIEW_FIELDS above for the cost measurement). The
      // orientation is `sentinel.cjs behindBy`'s and `epic-branch.sh`'s
      // `ahead_by`: `compare/<head>...<base>` counts what the BASE has that this
      // branch does not, which is how far behind the branch is.
      //
      // Skipped where GitHub has already said BEHIND or DIRTY: `baseMoved` fires
      // on those alone, so the call would buy nothing. UNKNOWN, BLOCKED, UNSTABLE
      // and CLEAN all get measured — CLEAN is the case this exists for.
      //
      // Strict on the answer, for the reason the epic compare below states: a
      // rate-limit message, an HTML error page and jq's `null` all survive
      // `parseInt` as NaN, and a zero nobody measured is worse than no field. An
      // unreadable compare therefore leaves the key ABSENT, which every reader
      // already treats as "GitHub did not report BEHIND" — the safe direction,
      // because the merge gate pays its own compare and refuses there.
      // A measured ZERO is written: positive evidence that the branch is current
      // beats the silence that means "nobody looked".
      if (entry.merge_state !== 'BEHIND' && entry.merge_state !== 'DIRTY') {
        const cmp = gh(['api', `${apiBase(repo)}/compare/${pr.headRefName}...${pr.baseRefName}`,
          '--jq', '.ahead_by'], { tolerate: true });
        const behind = typeof cmp === 'string' && /^\d+$/.test(cmp.trim()) ? parseInt(cmp.trim(), 10) : null;
        if (behind !== null) entry.behind_by = behind;
      }
      const gate = entry.architecture.required ? readArchitectureGate(repo, entry.head_sha, pr.body) : parseGate(pr.body);
      if (gate) entry.gate = gate;
      const { rows, note } = ghChecks(pr.number, repo);
      // check-state.cjs classifies; this file only records. The KEYS are the
      // board's contract — front.cjs's green test, escalation-record's
      // fingerprint and the stop gate all read exactly these — so the tallies
      // are copied across by name rather than spread in.
      const c = classify(rows);
      entry.checks = {
        total: c.total,
        failing: c.failing,
        pending: c.pending,
        // Both flags come from `classify`, not from `ghChecks`: the shape of the
        // answer (`[]` versus nothing at all) is what decides, and one place
        // decides it. `none_reported` is a genuine observed empty list — this PR
        // has no checks configured. `unavailable` is the reading that did not
        // happen, and it is recorded UNCONDITIONALLY beside it, because a board
        // where the key is simply missing cannot say whether the last sync found
        // the checks readable or predates the question.
        none_reported: c.none_reported,
        unavailable: c.unavailable,
      };
      // Only ever set with `unavailable` — it is the cause `gh` printed, and it
      // is what the front's why-message and the merge refusal quote.
      if (note) entry.checks.note = note;
    } else {
      entry.status = remoteBranches.has(t.branch) ? 'branched' : 'pending';
      entry.note = `PR #${pr.number} closed without merge`;
    }
  } else if (remoteBranches.has(t.branch) && (recorded || before?.pr || !rd.available
      || branchLookupAttempted && !branchLookupComplete
      || !emptyBranch(repo, t, remoteBranches, integrationBranch))) {
    entry.status = 'branched';
  }
  state[id] = entry;
}

const stackTickets = Object.fromEntries(Object.entries(tickets).map(([id, ticket]) => {
  const entry = state[id];
  return [id, entry.pr_branch && (entry.status === 'pr-open' || entry.status === 'merged')
    ? { ...ticket, branch: entry.pr_branch } : ticket];
}));

// ── epic state (needed BEFORE readiness: a cross-phase dependency is only
//    satisfied once its own phase's epic has landed on the default branch) ────
// Keyed per phase AND repo: one epic NAME per phase, but a separate branch (and
// integration PR) in every repository the phase touches. `epicKey` comes from
const epicInfo = {};
const retiredEpics = new Map();
const unprovenEpics = new Set();
const UNDELIVERED = new Set(['pending', 'branched']);
if (mode === 'epic-stacked') {
  for (const [phase, e] of Object.entries(epics)) {
    const phaseRepos = Array.isArray(e.repos) && e.repos.length
      ? e.repos.map((r) => r || null)
      : [...new Set(Object.values(tickets).filter((t) => String(t.phase) === String(phase)).map(repoOf))];
    for (const repo of (phaseRepos.length ? phaseRepos : [null])) {
      const rd = repoData.get(repo) || { available: false, prs: [], branches: new Set(), defaultBranch: null };
      const base = rd.defaultBranch || DEFAULT_BRANCH;
      const exists = rd.branches.has(e.branch);
      let ahead = 0;
      let landed = true;
      let landedReason = `epic ${e.branch} does not exist — nothing from this phase is outside ${base}`;
      if (exists) {
        const cmpPath = `${apiBase(repo)}/compare/${base}...${e.branch}`;
        const cmp = ghTry(['api', cmpPath, '--jq', '.ahead_by']);
        const n = cmp.status === 0 && /^\d+$/.test(cmp.stdout) ? parseInt(cmp.stdout, 10) : null;
        if (n === null) {
          ahead = null;
          landed = null;
          landedReason = cmp.status === 0
            ? `gh compare failed: ${cmpPath} answered ${JSON.stringify(cmp.stdout.slice(0, 80))}, not a commit count`
            : `gh compare failed: ${cmp.stderr || `gh api ${cmpPath} exited ${cmp.status}`}`;
        } else {
          ahead = n;
          landed = n === 0;
          landedReason = n === 0
            ? `epic ${e.branch} is 0 commits ahead of ${base} — its whole diff is in`
            : `epic ${e.branch} is ${n} commit(s) ahead of ${base}`;
        }
      }
      const observedPr = rd.prs.find((p) => p.headRefName === e.branch && p.state !== 'CLOSED') || null;
      let proof = FULL_SYNC ? null : previousEpicProof(phase, repo, e.branch);
      let previousPr = null;
      if (!observedPr && rd.available && FULL_SYNC) {
        listingStats.lookedUp += 1;
        previousPr = prsForBranch(repo, e.branch)
          .find((candidate) => candidate.headRefName === e.branch && candidate.state !== 'CLOSED') || null;
      }
      if (!proof && !observedPr && rd.available && !FULL_SYNC) {
        const hasLedgeredMerge = Object.entries(tickets).some(([id, ticket]) => {
          const previous = prev[id];
          const current = state[id];
          const before = current && current.status === 'merged' ? current : previous;
          const recorded = prLedger.entries[id];
          return String(ticket.phase ?? '') === String(phase) && repoOf(ticket) === repo
            && before && before.status === 'merged' && validMergeSha(before.merge_sha)
            && recorded && recorded.number === before.pr;
        });
        if (hasLedgeredMerge) {
          listingStats.lookedUp += 1;
          proof = prsForBranch(repo, e.branch)
            .filter((candidate) => candidate.headRefName === e.branch)
            .map((candidate) => ({
              number: candidate.number,
              branch: e.branch,
              state: candidate.state,
              base: candidate.baseRefName,
              landed: false,
              ...(mergeShaOf(candidate) ? { merge_sha: mergeShaOf(candidate) } : {}),
            }))[0] || null;
        }
      }
      const retirementWanted = Object.entries(tickets).some(([id, ticket]) => {
        if (String(ticket.phase) !== String(phase) || repoOf(ticket) !== repo || ticket.epic !== e.branch || !state[id]) return false;
        const parent = ticket.primary_parent && repoOf(tickets[ticket.primary_parent]) === repo ? ticket.primary_parent : null;
        if (parent && (!state[parent] || state[parent].status !== 'merged')) return false;
        return UNDELIVERED.has(state[id].status) || (state[id].status === 'pr-open' && state[id].pr_base === base);
      });
      if (!observedPr && proof && proof.state === 'MERGED' && proof.base === base
          && (validMergeSha(proof.merge_sha) || !retirementWanted || !rd.available)) {
        previousPr = { number: proof.number, state: 'MERGED', headRefName: e.branch, baseRefName: base,
          ...(validMergeSha(proof.merge_sha) ? { mergeCommit: { oid: proof.merge_sha } } : {}) };
      } else if (!observedPr && proof && rd.available && !FULL_SYNC) {
        listingStats.lookedUp += 1;
        const refreshed = prForNumber(repo, proof.number);
        previousPr = refreshed.find((candidate) => candidate.headRefName === e.branch && candidate.state !== 'CLOSED') || null;
      }
      // @contract: a live epic that contains its own merged result was cut again; that PR cannot retire it.
      const knownPr = observedPr || previousPr;
      let recut = exists && knownPr?.state === 'MERGED' && mergeShaOf(knownPr) && epicRecut(repo, mergeShaOf(knownPr), e.branch);
      if (recut === null) {
        if (Object.values(prev).some((row) => row?.epic_retired?.number === knownPr.number
            && row.epic_retired.branch === e.branch && row.epic_retired.merge_sha === mergeShaOf(knownPr))) recut = false;
        else unprovenEpics.add(epicKey(phase, repo));
      }
      const pr = recut ? null : knownPr;
      // "landed" = nothing from this phase is still waiting outside the default
      // branch (either the epic never started, or its whole diff is already in);
      let admitted = null;
      if (pr?.state === 'OPEN') {
        try { admitted = (!repo || localResolutions.get(repo)?.executable) ? currentReviewAdmission({
          worktreePath: ROOT, repo, graphDir: GRAPH_DIR, pr: pr.number,
          getPullRequest: () => prForNumber(repo, pr.number).find(candidate => candidate.number === pr.number),
        }) : null; } catch {}
      }
      const epicChecks = pr?.state === 'OPEN' ? epicPrChecks(pr.number, repo) : null;
      epicInfo[epicKey(phase, repo)] = { phase: String(phase), repo, branch: e.branch, base, exists, ahead, pr, landed, landed_reason: landedReason,
        checks: epicChecks,
        head: pr?.state === 'OPEN' && validOid(pr.headRefOid) ? pr.headRefOid : null,
        architecture: architectureTarget({ base: pr?.baseRefName || base, integrationBranch: base }),
        authenticated_architecture: admitted?.architecture.verdict || null };
      const retirement = recut !== null && pr && pr.headRefName === e.branch && pr.baseRefName === base
        && !rd.prs.some((candidate) => candidate.state === 'OPEN' && candidate.headRefName === e.branch)
        ? { number: pr.number, branch: e.branch, state: pr.state, base, merge_sha: mergeShaOf(pr) }
        : null;
      if (retiredEpicProof(retirement, e.branch)) retiredEpics.set(epicKey(phase, repo), retirement);
    }
  }
}

for (const [id, ticket] of Object.entries(tickets)) {
  if (skippedLanded.has(id)) continue;
  const entry = state[id];
  if (entry.status !== 'merged' || entry.merged_into !== ticket.epic) {
    delete entry.epic_pr;
    continue;
  }
  const info = epicInfo[epicKey(ticket.phase, repoOf(ticket))];
  const pr = info && info.pr;
  if (pr && Number.isSafeInteger(pr.number) && pr.headRefName === ticket.epic
      && pr.baseRefName === info.base && (pr.state === 'OPEN' || pr.state === 'MERGED')) {
    entry.epic_pr = {
      number: pr.number,
      branch: ticket.epic,
      state: pr.state,
      base: info.base,
      landed: info.landed === true,
    };
    if (pr.state === 'MERGED' && mergeShaOf(pr)) entry.epic_pr.merge_sha = mergeShaOf(pr);
    if (pr.state === 'OPEN' && info.checks) {
      entry.epic_pr.checks = info.checks;
      if (info.head) entry.epic_pr.head = info.head;
    }
  } else {
    delete entry.epic_pr;
  }
}

// `landed | not-landed | unknown` for one phase in one repository, WITH the
// observation behind it: a blocker whose reason is "unknown" has to name what
// could not be seen, or the board hands its reader a dead end. No epic record —
// direct-to-main, or a phase whose epic metadata predates epic-stacked — is
// `true`, because there is no epic that could still be ahead.
const phaseLanded = (phase, repo) => {
  if (mode !== 'epic-stacked') return { landed: true, reason: null };
  const info = epicInfo[epicKey(phase, repo)];
  if (!info) return { landed: true, reason: null };
  return { landed: info.landed, reason: info.landed_reason };
};

// ── readiness + the effective PR base each ticket should target ─────────────
// `ready` is computed for every not-yet-delivered status, `branched` included:
// a branch pushed without a PR is unfinished work, and leaving it out of the
// actionable front made a run declare "fixpoint" while a ticket sat idle.
for (const [id, t] of Object.entries(tickets)) {
  if (skippedLanded.has(id)) continue;
  const s = state[id];
  const deps = t.depends_on || [];
  const blockers = [];
  const reasons = {};
  const addBlocker = (key, reason) => {
    if (!blockers.includes(key)) blockers.push(key);
    if (!reasons[key]) reasons[key] = reason;
  };

  // Two facts about whether this ticket can be executed AT ALL, and they hold in
  // BOTH integration modes — so they are checked BEFORE the mode split, where
  // mode-specific dependency and base logic cannot skip them. They used to live
  // inside the epic-stacked branch alone (audit F27), so in direct-to-main —
  // including the legacy fallback a pre-epic tickets.json triggers — a
  // dependency-free ticket whose declared paths escape the repo, or whose
  // repository cannot be reached at all, still came out `ready` and was
  // dispatched to an executor that would find nothing.
  //
  // A path outside the repo root is unreachable from a worktree, so the ticket
  // cannot be executed as written — park it with the reason instead of offering
  // it as `ready`.
  if (t.unreachable_paths) {
    addBlocker('plan', 'files_modified points outside the repo — declare delivery.repo and use repo-relative paths (validate-graph warns with the exact entry)');
  }
  const ticketRepo = repoOf(t);
  const remote = repoData.get(ticketRepo) || { available: false };
  const local = ticketRepo ? localResolutions.get(ticketRepo) : null;
  if (ticketRepo && (!local || !local.executable)) {
    addBlocker(
      'repo',
      `repo ${ticketRepo} has no executable local checkout — ${local && local.reason ? local.reason : 'resolution did not return a usable checkout'}`,
    );
  }
  if (!remote.available) {
    const remoteReason = `repo ${ticketRepo || 'this repo'} is not reachable through gh — status unknown (could be inaccessible or nonexistent)`;
    const combined = ticketRepo && local && !local.executable
      ? `${remoteReason}; local resolution: ${local.reason}`
      : remoteReason;
    addBlocker('repo', combined);
  }

  if (mode === 'epic-stacked') {
    for (const d of deps) {
      if (!state[d]) continue;
      const sameRepo = repoOf(tickets[d]) === repoOf(t);
      const sameTicketPhase = tickets[d] && samePhase(tickets[d], t);
      if (!sameRepo) {
        // A branch in another repository cannot be cascaded from at all, so the
        // parent has to be MERGED there (its contract is then in that repo's
        // epic). Requiring the whole foreign phase to land on main would stall
        // the consumer side for no benefit — the contract is what it needs.
        if (state[d].status !== 'merged') {
          blockers.push(d);
          reasons[d] = `cross-repo parent in ${repoOf(tickets[d]) || 'this repo'} must be MERGED first (branches do not cascade across repos)`;
        }
      } else if (sameTicketPhase) {
        // cascade: a parent only needs a BRANCH to stack off — no merge wait
        if (state[d].status === 'pending') {
          blockers.push(d);
          reasons[d] = 'parent has no branch yet (nothing to cascade from)';
        }
      } else {
        // A cross-phase parent cannot be cascaded from: its contract only counts
        // once its own phase's epic is on the integration branch. THREE distinct
        // facts, so three distinct sentences — the single condition said "epic
        // still ahead" even when the parent PR was not merged at all, and said
        // the same when the comparison had simply failed. "Positive evidence"
        // means the board reports what was observed, and `unknown` is not
        // `not-landed`: it is retried, and a person reading the board is told
        // which observation is missing rather than being sent to look at an epic.
        const integ = repoData.get(repoOf(t)).defaultBranch || DEFAULT_BRANCH;
        const ph = phaseLanded(tickets[d].phase, repoOf(tickets[d]));
        if (state[d].status !== 'merged') {
          blockers.push(d);
          reasons[d] = `cross-phase parent must be MERGED and its phase ${tickets[d].phase} epic landed on ${integ} first (parent is ${state[d].status})`;
        } else if (ph.landed === null) {
          blockers.push(d);
          reasons[d] = `integration state unknown (${ph.reason}) — retried next sync`;
        } else if (ph.landed === false) {
          blockers.push(d);
          reasons[d] = `cross-phase parent must land on ${integ} first (phase ${tickets[d].phase} epic still ahead)`;
        }
      }
    }
    // THE BASE IS ONE FIELD WITH TWO JOBS (ADR-006 D3): it decides what the
    // review diff shows AND where the squash LANDS. A parent's ticket branch is
    // a legal base only while that parent's PR is still open — the post-merge
    // retarget is what then gives both properties. Once the parent has merged,
    // its branch is a limb: its content is in the epic, nothing will carry a
    // child squashed onto it any further, and PR #52 proved that failure is
    // invisible from every board the conveyor prints (the ticket read `merged`,
    // the PR read merged, and the epic did not have the work).
    //
    // Resolution is THIS reader's because it is the only one holding the live
    // parent status. Every arm carries its reason, because the one thing the
    // incident's board could not say was WHY the base it printed was the base.
    //
    // A missing fact must not resolve to a branch. `pending` is not "the parent
    // is early", it is "no branch was observed on the remote", and an
    // unreachable repo makes every status in it a non-observation — both used to
    // yield `tickets[pp].branch`, i.e. a base that may not exist at all. The
    // epic always exists (Step 0 ensures it), so it is the safe fall-back in
    // every unproven case, and `base-merge` keeps the diff a single slice.
    //
    // A stale tickets.json (generated before repos were part of the graph) can
    // still carry a foreign primary parent; never emit a base that does not
    // exist in this ticket's repo — `gh pr create --base` would just fail.
    const pp = t.primary_parent && repoOf(tickets[t.primary_parent]) === repoOf(t) ? t.primary_parent : null;
    const diamond = nonPrimaryParents(id, tickets).filter((d) => state[d]);
    const cascade = [];
    for (const d of diamond) {
      const carrier = cascadeCarrier(d, tickets, state, t.epic, repoOf(t) || ownRepositorySlug);
      if (carrier.landed) continue;
      if (carrier.branch) {
        cascade.push({ parent: d, branch: carrier.branch });
        continue;
      }
      addBlocker(d, `non-primary parent ${d} is ${state[d].status} — ${id}'s worktree is cut from ${t.primary_parent} ` +
        `and receives ${d} through ${t.epic} or a live branch carrying it; neither exists yet (${carrier.reason})`);
    }
    const ppState = pp ? state[pp] : null;
    const ppBranch = pp && stackTickets[pp] ? stackTickets[pp].branch : null;
    const ppRepoOk = pp ? (repoData.get(repoOf(tickets[pp])) || {}).available === true : false;
    if (!pp) {
      s.base = t.epic;
      s.base_reason = `no primary parent — a root ticket PRs into ${t.epic}`;
    } else if (ppState && ppState.status === 'merged') {
      const intoTicket = Boolean(ppState.merged_into) && ppState.merged_into !== t.epic
        && Object.entries(tickets).some(([otherId, other]) => other && repoOf(other) === repoOf(t)
          && (other.branch === ppState.merged_into || stackTickets[otherId].branch === ppState.merged_into));
      const landing = intoTicket ? cascadeCarrier(pp, stackTickets, state, t.epic) : { landed: true };
      if (landing.branch) {
        s.base = landing.branch;
        s.base_reason = `${pp} is MERGED into ${ppState.merged_into}, whose ticket ${landing.via} is still ${state[landing.via].status} — the base is ${landing.branch}; the sentinel retargets this PR onward when that one lands`;
      } else if (landing.landed) {
        s.base = t.epic;
        s.base_reason = `${pp} is MERGED, so its branch is no longer where work lands — the base is ${t.epic} (base-merge it in first to keep the review diff one slice)`;
      } else {
        s.base = t.epic;
        addBlocker(pp, `primary parent ${pp} is merged, but where it landed cannot be traced to ${t.epic} or a live ticket branch (${landing.reason})`);
        s.base_reason = `${pp} is MERGED into an untraceable destination — no base is proposed until that is resolved`;
      }
    } else if (!ppState) {
      s.base = t.epic;
      s.base_reason = `${pp}'s status could not be read (no entry in delivery state) — falling back to ${t.epic} rather than resolving a missing fact to a branch`;
    } else if (!ppRepoOk) {
      s.base = t.epic;
      s.base_reason = `${pp}'s status could not be read (repo ${repoOf(tickets[pp]) || 'this repo'} is not reachable through gh) — falling back to ${t.epic} rather than resolving a missing fact to a branch`;
    } else if (!ppBranch) {
      s.base = t.epic;
      s.base_reason = `${pp} carries no branch in the graph — falling back to ${t.epic}`;
    } else if (ppState.status === 'pending') {
      s.base = t.epic;
      s.base_reason = `${pp} has no branch on the remote yet (status pending) — ${ppBranch} is not a base that exists, so the base is ${t.epic}`;
    } else {
      s.base = ppBranch;
      s.base_reason = `${pp} is ${ppState.status} — cascade off ${ppBranch}; the sentinel retargets this PR onto ${t.epic} when ${pp} lands`;
    }
    s.epic = t.epic;
    const retirement = retiredEpics.get(epicKey(t.phase, repoOf(t)));
    const retiredArm = !pp || (ppState && ppState.status === 'merged');
    if (retirement && retiredArm && s.base === t.epic) {
      const integ = (repoData.get(repoOf(t)) || {}).defaultBranch || DEFAULT_BRANCH;
      const candidate = { ...s, integration_branch: integ, epic_retired: retirement };
      const retiredBase = retiredEpicBase(t, candidate, pp ? ppState : null);
      if (retiredBase) {
        s.base = retiredBase;
        s.integration_branch = integ;
        s.epic_retired = retirement;
        s.base_reason = `${t.epic} landed on ${retiredBase} via PR #${retirement.number} (merge ${retirement.merge_sha})`
          + (s.status === 'pr-open' ? ` and PR #${s.pr} already targets ${retiredBase}` : ` and ${id} has no open PR yet`)
          + ` — the base is ${retiredBase}` + (pp ? `; ${pp} stays merged into ${ppState.merged_into}` : '');
      }
    }
    if (diamond.length && blockers.length === 0) {
      s.base_merge = t.epic;
      s.base_reason += `; ticket-worktree.sh create merges ${t.epic} in for non-primary parent(s) ${diamond.join(', ')}`;
      const carried = [...new Set(cascade.map((c) => c.branch).filter((branch) => branch !== s.base))];
      if (carried.length) {
        s.cascade_merge = carried;
        s.base_reason += `; cascade: ${cascade.map((c) => `${c.parent} via ${c.branch}`).join(', ')} merged in now, `
          + `and the PR merges only after ${cascade.map((c) => c.parent).join(', ')} land in ${t.epic}`;
      }
    }

    // The sentinel's mandate boundary, computed rather than judged: `stacked`
    // means the open PR targets this phase's epic or a parent ticket branch IN
    // ITS OWN REPO, and landing it only moves work within the stack. Anything
    // else — above all a PR pointed at the integration branch — is `integration`
    // and stays a human merge, whatever pipeline.auto_merge says.
    if (s.status === 'pr-open') {
      const integ = (repoData.get(repoOf(t)) || {}).defaultBranch || DEFAULT_BRANCH;
      const stackable = new Set([t.epic]);
      for (const [otherId, other] of Object.entries(tickets)) {
        if (otherId !== id && repoOf(other) === repoOf(t)) stackable.add(stackTickets[otherId].branch);
      }
      s.integration_branch = integ;
      s.architecture = architectureTarget({ base: s.pr_base, integrationBranch: integ });
      s.merge_scope = s.pr_base && s.pr_base !== integ && stackable.has(s.pr_base) ? 'stacked' : 'integration';
    }
  } else {
    for (const d of deps) {
      if (!state[d]) continue;
      if (state[d].status !== 'merged') {
        blockers.push(d);
        reasons[d] = 'parent not merged (direct-to-main waits for the merge)';
      }
    }
    const unmergedDep = deps
      .filter((d) => state[d] && state[d].status !== 'merged' && tickets[d] && repoOf(tickets[d]) === repoOf(t))
      .sort((a, b) => (tickets[b].wave || 0) - (tickets[a].wave || 0))[0];
    const integ = repoData.get(repoOf(t)).defaultBranch || DEFAULT_BRANCH;
    s.base = unmergedDep ? stackTickets[unmergedDep].branch : integ;
    // Same field, same obligation to say why it holds that value — direct-to-main
    // waits for the MERGE, so an unmerged dependency is the only thing that can
    // move the base off the integration branch here.
    s.base_reason = unmergedDep
      ? `direct-to-main: ${unmergedDep} is not merged yet — stacking on ${s.base}`
      : `direct-to-main: no unmerged dependency in this repo — the base is ${integ}`;
  }

  if (unprovenEpics.has(epicKey(t.phase, repoOf(t))) && s.base === t.epic) {
    blockers.push(t.epic);
    reasons[t.epic] = 'integration state unknown (gh compare failed) — retried next sync';
  }
  if (UNDELIVERED.has(s.status)) {
    s.ready = blockers.length === 0;
    if (blockers.length) {
      s.blocked_by = blockers;
      s.blocked_reasons = reasons;
    }
    // a branched ticket is ready AND already has its branch: the missing step is
    // the PR, not the code — the board says so explicitly.
    if (s.status === 'branched') s.needs_pr = true;
  }
}

// ── reap safety (the reaper force-deletes branches, so it must be mechanical) ─
// A ticket is reapable only when its work is merged AND nothing live still hangs
// off its branch: no OPEN PR from it, and no OPEN PR targeting it as a base
// (deleting the branch would orphan a cascade child).
for (const [id, t] of Object.entries(tickets)) {
  const s = state[id];
  // scoped to the ticket's OWN repo: an identical branch name elsewhere says
  // nothing about whether this branch is safe to force-delete
  const rd = repoData.get(repoOf(t));
  const pool = rd.prs;
  const heads = new Set([t.branch, stackTickets[id].branch]);
  const openFromBranch = pool.filter((p) => p.state === 'OPEN' && heads.has(p.headRefName)).map((p) => p.number);
  const openOntoBranch = pool.filter((p) => p.state === 'OPEN' && heads.has(p.baseRefName)).map((p) => p.number);
  const completeOpenListing = rd.openListAvailable && !rd.truncated;
  s.reapable = completeOpenListing && s.status === 'merged' && openFromBranch.length === 0 && openOntoBranch.length === 0;
  if (s.status === 'merged' && !s.reapable) {
    s.reap_blocked_by = { open_from_branch: openFromBranch, open_onto_branch: openOntoBranch };
    if (!completeOpenListing) s.reap_blocked_by.listing_complete = false;
  } else delete s.reap_blocked_by;
}

// ── timestamps + journal every REAL status transition ───────────────────────
const transitions = [];
for (const [id, entry] of Object.entries(state)) {
  if (skippedLanded.has(id)) continue;
  const before = prev[id];
  const unchanged = before && before.status === entry.status;
  entry.since = unchanged && before.since ? before.since : nowIso;

  // "awaiting merge" is its OWN clock: `since` only moves on a status change, so
  // measuring the merge tail with it reported the age of the PR instead of the
  // time it has been mergeable. Carry a dedicated stamp, and when there is no
  // local history fall back to the PR's creation time (a conservative floor)
  // rather than inventing "0h" and suppressing the warning entirely.
  // `isGreen`, not the arithmetic that used to be written out here: an
  // `unavailable` reading has all-zero tallies, so `failing === 0 && pending === 0`
  // started this clock off a call that never answered — and the warning it feeds
  // says "approved+green — awaiting merge", which is a claim about checks nobody
  // read. The `entry.checks &&` guard stays: a ticket with no checks object at
  // all has no clock, which is not the same as one whose checks are empty.
  const green = entry.checks && isGreen(entry.checks);
  const mergeable = entry.status === 'pr-open' && !entry.draft && entry.review_decision === 'APPROVED' && green;
  if (mergeable) {
    entry.mergeable_since = (before && before.mergeable_since) || entry.pr_created_at || nowIso;
    entry.mergeable_since_is_floor = !(before && before.mergeable_since);
  }
  if (!unchanged) {
    transitions.push({ ts: nowIso, event: 'status_change', ticket: id, from: before ? before.status : null, to: entry.status, pr: entry.pr });
  }
}

fs.mkdirSync(GRAPH_DIR, { recursive: true });

// @invariant: since/mergeable_since derive from nowIso — excluded so the YAML is a pure fn of GitHub state
const YAML_VOLATILE_FIELDS = new Set(['since', 'mergeable_since']);
const yaml = [];
for (const id of Object.keys(state).sort()) {
  const s = canonicalValue(state[id]);
  yaml.push(`${JSON.stringify(id)}:`);
  for (const [k, v] of Object.entries(s)) {
    if (YAML_VOLATILE_FIELDS.has(k)) continue;
    yaml.push(`  ${k}: ${JSON.stringify(v)}`);
  }
}

// ── the actionable front and the stop verdict (front.cjs) ───────────────────
// AUTO_MERGE/DRIFTED/ESCALATED do not depend on this run's own journal append,
// so they are computed here; ciEstimates DOES (see below), so computeFront
// itself moves inside the locked section, after the append. The dispatch overlay
// is read inside that section too, for a different reason — see it below.
// An unparseable config authorizes nothing, so the policy this board publishes —
// `auto_merge` in delivery-front.json, `autoMerge` into computeFront, and the
// line printed below — is `off` whatever the defaults say.
const AUTO_MERGE = CFG_VALID && cfg.auto_merge === 'epic' && mode === 'epic-stacked';
// An invalid config must not collapse the tracker policy to the parsed
// defaults. Use a non-empty sentinel status to keep every ready pending ticket
// fail-closed, and carry the same human-readable refusal that the standalone
// front prints. The sentinel is never a real Jira status and no record can
// satisfy it.
const TRACKER_STATUSES = CFG_VALID ? cfg.jira_todo_statuses : ['__config_invalid__'];
const CONFIG_REFUSAL = CFG_VALID
  ? null
  : `front: no policy is in effect — ${CFG_ERROR.relative} ${CFG_ERROR.message}. `
    + 'Every board below is the most restrictive reading, not this project\'s decision: '
    + 'nothing may be auto-merged and nothing may be dispatched until the file parses '
    + '(a `waiting.merge_human` entry below is still a human\'s option).';
// Drift verdicts recorded by earlier runs, minus any whose plan has since been
// re-planned (drift-record binds each verdict to the plan's content hash, so the
// park lifts by itself). Without this the front hands a stale plan back to an
// executor on every run, however many times it has already been judged.
const DRIFTED = activeDrift(ROOT);
// Parks recorded by earlier runs, minus any whose subject has since moved. The
// state we just rebuilt IS the comparison, so it is passed in rather than re-read.
//
// The RECORDS ({kind, reason}), not the flat {ticket: reason} view this file used
// to read. The two park kinds expire against different subjects and are therefore
// described by different sentences, and the flat view has already thrown the kind
// away — so a `plan_defect` park arrived here wearing the ESCALATION lifetime
// ("it lifts once the PR moves"), which is false for a verdict bound to the plan
// hash: pushing to the PR lifts nothing, and the human told otherwise waits for an
// event that cannot come. escalation-record says the bare string must not be
// rendered; this was the one caller that still did.
const ESCALATED = Object.fromEntries(Object.entries(activeParks(ROOT, state))
  .filter(([id]) => !controllerTickets.has(id)));
let runScope = null;
for (const id of controllerTickets) {
  if (!state[id]) continue;
  const ticket = tickets[id];
  state[id].dependency_mode = ticket.dependency_mode ?? 'legacy';
  state[id].dependency_epoch = ticket.dependency_epoch ?? null;
  state[id].dependency_digest = dependencyDigest(ticket);
  const oid = repoData.get(repoOf(ticket))?.branchHeads?.get(state[id].base);
  if (validMergeSha(oid)) state[id].base_oid = oid;
}

// Hold the tracker-record lock for the complete snapshot publish. Tracker
// writers commit their cache under that lock, so this prevents state-sync from
// reading the tracker snapshot and then publishing a board that races a new
// observation in between. The tracker lock is outermost because tracker writers
// also acquire `state` after it; keeping the shared tracker-record -> state order
// avoids a deadlock.
const lockDir = lockDirFor(ROOT);
progress('tracker-lock', { metrics: { refresh_remote_calls: remoteCalls } });
const published = stateLock(lockDir, 'tracker-record', () => {
  progress('state-lock');
  return stateLock(lockDir, 'state', () => {
    const lockedAt = process.hrtime.bigint();
    try {
      if (!publicationOwners.length && !fs.existsSync(path.join(GRAPH_DIR, 'runs'))) return publishState();
      const store = createGraphRunStore(GRAPH_DIR);
      return store.transact(facts => publishState(facts));
    }
    finally {
      progress('publication', { metrics: { publication_state_lock_ms: Number(process.hrtime.bigint() - lockedAt) / 1e6 } });
    }
  }, { label: 'state-sync' });
}, { label: 'state-sync tracker snapshot' });

function publishState(runFacts) {
  progress('publication');
  // FIRST inside the lock, ahead of the journal append and every write. Nothing
  // this run holds was read under the lock — `prev`, the timestamps and every
  // `gh` observation were gathered minutes ago, because they have to be — so a
  // newer sync can have published in the meantime. Its JSON is valid, coherent
  // and NEWER, and replacing it rolls the board back: apparent status reversals,
  // duplicated transitions, ownership and reap decisions taken off facts that
  // have already been superseded (audit F13). The transitions go with it: they
  // were computed against a `prev` that is now the snapshot before last, so
  // appending them would journal changes that either already landed or never
  // happened.
  if (dependencyOwners(publicationEpics()) !== dependencyOwners(publicationOwners)) {
    throw new Error('epic ownership or dependency mode changed during synchronization; retry with the current owner');
  }
  if (epicBinding) authenticateEpicObserver(GRAPH_DIR, epicBinding);
  const onDisk = readMeta();
  const anchored = runFacts && matchesPublicationHead(GRAPH_DIR, runFacts.publication_head);
  const previous = anchored ? readPublishedUnlocked(GRAPH_DIR) : null;
  if (publicationOwners.length && (epicBinding || parkedArg === -1)) {
    runParked = (previous?.front?.parked_by_run || []).filter(id => !controllerTickets.has(normalizeTicketId(id)));
  }
  const diskObserved = onDisk && onDisk.observed_at ? Date.parse(onDisk.observed_at) : NaN;
  const ourObserved = Date.parse(OBSERVED_AT);
  const coherentPredecessor = previous?.ok && Number.isFinite(diskObserved)
    && Number.isFinite(Date.parse(previous.metadata.generated_at))
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$|^[a-f0-9]{32}$/.test(previous.metadata.generation_identity || '');
  if ((!runFacts || coherentPredecessor) && Number.isFinite(diskObserved)
      && Number.isFinite(ourObserved) && diskObserved > ourObserved) {
    return { stale: onDisk };
  }
  if (recoveredBindings.size) {
    stateLock(lockDir, 'pr-ledger', () => {
      const ledger = readLedger(GRAPH_DIR);
      let changed = false;
      for (const [id, binding] of recoveredBindings) {
        const existing = ledger.entries[id];
        if (existing) {
          if (existing.number !== binding.number || existing.head !== binding.head || !sameRepo(existing.repo, binding.repo)) {
            throw new Error(`PR ledger binding for ${id} changed during synchronization; retry with the current ledger`);
          }
          continue;
        }
        ledger.entries[id] = binding;
        changed = true;
      }
      requireBudget();
      if (changed) writeAtomic(path.join(GRAPH_DIR, PR_LEDGER_STORE), JSON.stringify(ledger, null, 2) + '\n');
    }, { label: 'state-sync PR ledger recovery' });
  }
  // One counter for the whole trio, bumped once per PUBLISHED snapshot — so
  // "state, yaml and front were written together" is a fact a reader can check
  // rather than a property of this file it has to trust.
  const generation = (onDisk && Number.isSafeInteger(onDisk.generation) && onDisk.generation > 0
    ? onDisk.generation : 0) + 1;
  // A refused publication must break the predecessor bridge. If the config is
  // repaired before the next sync, the invalid snapshot is still the current
  // boundary and must not resurrect an observation from before it.
  const previousGenerationIdentity = onDisk && CFG_VALID && (!runFacts || coherentPredecessor)
    ? metadataIdentity(GRAPH_DIR) : null;
  const generationIdentity = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
  // Tracker observations are written after the previous snapshot and before
  // this publish. They are bound to the generation current on disk, so the
  // active reader feeds them into this new snapshot. The following state-sync
  // sees the next generation and expires the observation, forcing a fresh read
  // for any pending ticket that was not taken this round.
  const trackerRecords = CFG_VALID
    ? activeTrackersForPublishLocked(GRAPH_DIR, TRACKER_STATUSES)
    : {};

  const dispatchedNow = activeDispatches(ROOT, state);
  const sharedCapacity = sharedCapacityFor(dispatchedNow);
  requireBudget();
  if (transitions.length) {
    fs.appendFileSync(JOURNAL, transitions.map((t) => JSON.stringify(t)).join('\n') + '\n');
  }
  const scheduling = {
    autoMerge: AUTO_MERGE, drifted: DRIFTED, escalated: ESCALATED,
    configInvalid: !CFG_VALID,
    mergeWithoutCi: CFG_VALID && cfg.merge_without_ci === true,
    maxConcurrentAgents: CFG_VALID ? cfg.max_concurrent_agents : 0,
    trackerStatuses: TRACKER_STATUSES,
    trackerRecords,
    // The dispatches still in force — the tickets an agent is holding RIGHT NOW.
    //
    // Three writers produce delivery-front.json (front.cjs's CLI, dispatch-record's
    // `refreshFront`, and this file) and this one was blind to the overlay, so a
    // resync turned the board back into `execute: …/finalize: …` with
    // `waiting.dispatched: []` until the next `dispatch-record.cjs mark` happened
    // to rewrite it. The stop gate reads that file: in the window between, it
    // blocked over work already in flight — three times in one session on
    // 2026-09-07, each time after a background guard synced while six to ten
    // tickets were with agents, each time repaired by hand with `mark`. The guards
    // sync on their own schedule, so no sequencing of the main loop's own calls
    // closes that window; only this does. Expiry stays entirely
    // `activeDispatches`'s decision — nothing here decides how long one lives.
    //
    // READ INSIDE THE LOCK, and that is the whole reason it is not hoisted beside
    // DRIFTED/ESCALATED above. `mark` writes its store under the `dispatch-record`
    // lock and only THEN takes `state` to refresh the board, so a read taken
    // before we queue for `state` can miss a record whose own front write we are
    // about to overwrite: our older overlay wins and the ticket is offered again —
    // this ticket's defect, one window narrower. It is refreshFront's own rule
    // ("the READ, the COMPUTE and the WRITE all sit inside the `state` lock"),
    // which exists because reading first and locking only the write is the
    // lost-update this repo has already paid for twice.
    dispatched: dispatchedNow,
    ...(sharedCapacity ? { sharedCapacity } : {}),
    // Expected CI length per ticket, a per-repo median over the LOCAL journal —
    // the front's last ordering key before the id (front.cjs). Note what does
    // NOT feed it: no per-PR `gh` field. Adding one to the bulk window is the
    // 41s-vs-7s regression this file already carries a warning about.
    ci_estimates: ciEstimates(GRAPH_DIR, tickets),
    // The epic observations THIS sync just made — `landed | not-landed | unknown`
    // per phase per repo, keyed by front.cjs's own `epicKey`. It is what makes
    // `left_behind` evidence instead of arithmetic: the board used to call a
    // ticket left behind whenever some HIGHER-NUMBERED phase had a merged ticket,
    // which said nothing about the ticket's own phase and mislabelled phase 24's
    // live chain the moment phase 26 landed three tickets (2026-09-07). This file
    // is the only one that has asked GitHub, so it is the only one that can
    // answer; a caller with no such observation gets no left-behind at all.
    epics: epicInfo,
  };
  const protectedOwned = controllerTickets.size ? Object.keys(state).filter(id => !controllerTickets.has(id)) : undefined;
  const holds = boardHolds(GRAPH_DIR, tickets, state, runParked);
  runScope = scopeTickets ? scopeWithRepairs(scopeTickets, { tickets, state,
    causes: scopeTickets ? holds.sharedCauses : {},
    parked: new Set([...runParked, ...Object.keys(DRIFTED), ...Object.keys(ESCALATED)]) }) : null;
  const scopedOwned = ownedWithinScope(protectedOwned, runScope);
  const front = computeFront(tickets, state, { ...scheduling, epics: scheduling.epics, parked: runParked, ...boardHolds(GRAPH_DIR, tickets, state, runParked),
    ...(scopedOwned ? { ownedTickets: scopedOwned } : {}) });
  if (CONFIG_REFUSAL) {
    front.config_invalid = CONFIG_REFUSAL;
    front.fixpoint = false;
  }
  const statePayload = JSON.stringify(state, null, 2) + '\n';
  const projectedObservation = observationProjection(state);
  if (runFacts) {
    const { candidateDigests, policyFingerprint } = require('./epic-admission.cjs');
    scheduling.admission_policy = policyFingerprint(cfg);
    scheduling.admission_eligibility = {};
    for (const owner of Object.values(runFacts?.epics || {})) {
      for (const id of owner.membership) {
        const row = state[id];
        const park = owner.checkpoint.parks[id];
        const parent = tickets[id]?.primary_parent;
        const handoff = owner.checkpoint.handoff[parent];
        const parked = Boolean(row && park && row.status !== 'merged' && (!park.head_sha || park.head_sha === row.head_sha)
          && (!park.fingerprint || park.fingerprint === escalationFingerprint(row)));
        if (parked || handoff) {
          scheduling.admission_eligibility[id] = { parked, handoff: handoff ? digest(handoff) : null };
        }
      }
    }
    projectedObservation.scheduling = scheduling;
    projectedObservation.admission = candidateRevisions(CFG_VALID && coherentPredecessor && Number.isFinite(ourObserved)
      && !previous.observation.scheduling?.configInvalid ? previous.observation.admission : null,
    CFG_VALID ? candidateDigests({
      graphDir: GRAPH_DIR, tickets, state, observation: projectedObservation, ids: controllerTickets,
    }) : {});
  }
  const observationBody = canonicalJson(projectedObservation);
  const observationDigest = sha256(observationBody);
  requireBudget();
  writeAtomic(STATE, statePayload);
  failAfterPublish('state');
  // @invariant: no `#` line — generation rides delivery-state-meta.json and the stdout line below instead
  requireBudget();
  writeAtomic(path.join(GRAPH_DIR, 'delivery-state.yaml'), yaml.join('\n') + '\n');
  failAfterPublish('yaml');
  // `dispatches_applied_at` is stamped the way `refreshFront` stamps it, and
  // UNCONDITIONALLY — including when no dispatch is live. Its absence is the
  // signature of a writer blind to the overlay, which is exactly the defect this
  // stamp exists to make visible; making it conditional would restore that
  // ambiguity for every quiet board. Here it equals `generated_at` by
  // construction (one sync, one moment); after a `mark` it runs ahead, which is
  // why the stop gate reads `generated_at` alone for freshness and never this.
  //
  // `generation`/`observed_at` here are the ADVISORY copy — `refreshFront`
  // rebuilds this file from a fixed key list, so a `dispatch-record mark` drops
  // them and the board carries no generation until the next sync. That is fine
  // for a reader and would be fatal for the compare-and-swap above, which is why
  // that reads META and never this.
  const frontPayload = JSON.stringify({ generated_at: nowIso, observed_at: OBSERVED_AT, generation, parked_by_run: runParked, ...(runScope ? { scope_by_run: runScope } : {}), auto_merge: AUTO_MERGE ? 'epic' : 'off', dispatches_applied_at: nowIso, ...front }, null, 2) + '\n';
  requireBudget();
  writeAtomic(FRONT, frontPayload);
  failAfterPublish('front');
  // Written LAST, and that ordering is the publish itself: the generation on disk
  // only advances once the trio it describes is fully in place, so a sync that
  // dies mid-write leaves the previous generation standing and the next run
  // rewrites everything rather than trusting a half-published board.
  failAfterPublish('metadata');
  const metadata = {
    schema_version: PUBLISH_SCHEMA_VERSION,
    generation,
    generation_identity: generationIdentity,
    previous_generation_identity: previousGenerationIdentity,
    observed_at: OBSERVED_AT,
    generated_at: nowIso,
    by: 'state-sync',
    pid: process.pid,
    observation_generation: generation,
    observation_projection: projectedObservation,
    binding: {
      schema_version: PUBLISH_SCHEMA_VERSION,
      state_digest: sha256(statePayload),
      front_digest: sha256(frontPayload),
      observation_digest: observationDigest,
      observation_generation: generation,
    },
  };
  const metadataBody = JSON.stringify(metadata, null, 2) + '\n';
  requireBudget();
  writeAtomic(META, metadataBody);
  failAfterPublish('anchor');
  if (runFacts) runFacts.publication_head = publicationHead(GRAPH_DIR);
  return { front, generation, metrics: {
    publication_observation_rows: Object.keys(state).length,
    publication_observation_bytes: Buffer.byteLength(observationBody),
  } };
}

if (!published.stale) progress('publication', { publication: 'committed', metrics: published.metrics });
if (epicBinding && !published.stale) {
  requireBudget();
  const view = readEpicView({ graphDir: GRAPH_DIR, epicBinding });
  if (!view.ok) throw new Error(view.reason);
  published.front = view.front;
}

for (const w of cfgWarnings) console.log(`⚠ config: ${w}`);
const gsdSyncDeprecation = cfgWarnings.find((warning) => warning.startsWith('pipeline.gsd_sync is deprecated'));
const gsdSyncSummary = gsdSyncDeprecation ? ` — ${gsdSyncDeprecation}` : '';

if (published.stale) progress('publication', { publication: 'retained' });
publishGsdProjection();
progress('finalization');
requireBudget();

// A refusal is an OUTCOME, not a failure: the board on disk is the better of the
// two snapshots and the run that has it is the one driving. Exit 0 before any
// board line — printing a summary built from facts we just declined to publish is
// how a run acts on a rollback it decided against.
if (published.stale) {
  const m = published.stale;
  console.log(
    `state-sync: a newer snapshot (generation ${Number.isInteger(m.generation) ? m.generation : '?'}, ` +
    `observed ${m.observed_at}) landed while this one was reading — kept the newer one`
  );
  console.log(
    `  this run observed ${OBSERVED_AT} and wrote nothing. Nothing is lost: the newer board already ` +
    `reflects GitHub more recently than this read does. Re-run state-sync for the current front.${gsdSyncSummary}`
  );
  return;
}
const front = published.front;
if (epicBinding) {
  for (const info of Object.values(epicInfo)) {
    if (Number(/^\d+/.exec(info.phase)?.[0]) === epicBinding.phase) printMissingEpicPr(info);
  }
  for (const line of formatFront(front)) console.log(line);
  console.log(`state-sync: published generation ${published.generation} for epic phase ${epicBinding.phase}`);
  return;
}

function printMissingEpicPr(info) {
  if (!info.exists || info.ahead === null || info.ahead <= 0 || info.pr) return;
  const { shellQuote } = require('./epic-admission.cjs');
  const phase = Number(/^\d+/.exec(info.phase)?.[0]);
  const where = info.repo ? ` [${info.repo}]` : '';
  const directory = info.repo ? localResolutions.get(info.repo)?.repository_root : ROOT;
  const bound = epicBinding?.phase === phase;
  let owned = bound || publicationOwners.some(record => record.identity.phase === phase);
  if (!bound && directory) {
    try {
      owned = require('./deliver-dispatch.cjs').epicOwnerRequired({
        graphDir: GRAPH_DIR, phase, worktree: directory, branch: info.branch, base: info.base });
    } catch { owned = true; }
  }
  const command = () => `from ${shellQuote(directory)} run ${shellQuote(path.join(__dirname, 'epic-branch.sh'))} pr ${shellQuote(info.branch)} ${shellQuote(info.base)} --graph ${shellQuote(GRAPH_DIR)} --phase ${phase}`;
  const repoArg = info.repo ? ` --repo ${shellQuote(info.repo)}` : '';
  let remedy;
  if (owned) {
    const selector = '"${SHIPYARD_EPIC_BINDING:?current epic owner binding required}"';
    remedy = bound && directory
      ? `${command()} --binding ${selector}${repoArg}`
      : 'recover the current epic owner and its repository checkout before retrying';
  } else {
    remedy = directory
      ? `open it: ${command()}${repoArg}`
      : `open it from a local checkout of ${info.repo}: none is known; configure pipeline.repos and re-run state-sync`;
  }
  console.log(`⚠ epic ${info.branch}${where} has ${info.ahead} commit(s) but no PR into ${info.base} — ${remedy}`);
}

// ── board summary on stdout for the /shipyard:deliver skill ──
function ageH(sinceIso) { return (Date.parse(nowIso) - Date.parse(sinceIso)) / 3_600_000; }
function ageLabel(sinceIso) { const h = ageH(sinceIso); return h >= 48 ? `${Math.round(h / 24)}d` : `${Math.round(h)}h`; }

if (epicNotice) console.log(`note: ${epicNotice}`);
for (const n of notices) console.log(`⚠ ${n}`);
console.log(`PR listing: listed_open=${listingStats.listedOpen}, looked_up=${listingStats.lookedUp}, skipped_landed=${listingStats.skippedLanded}`);
console.log(`integration mode: ${mode}${mode === 'epic-stacked' ? ` (→ ${DEFAULT_BRANCH} via epic)` : ` (→ ${DEFAULT_BRANCH})`} [base from ${DEFAULT_BRANCH_SOURCE}]`);
console.log(`model policy: ${cfg.model_policy} | max attempts: ${cfg.max_attempts}`);
// The `⚠ config: … INVALID …` line comes from the warnings loop above (loadConfig
// composes it, so the board and every other reader quote one sentence). This line
// carries the CONSEQUENCE, and the epic-stacked note below it must not fire on an
// invalid config: `auto_merge` is then the default rather than something the file
// set, and blaming the integration mode for it would name the wrong cause.
const autoMergeNote = !CFG_VALID
  ? ' — the configuration does not parse, so no policy is in effect (fix .planning/config.json and re-sync)'
  : (cfg.auto_merge === 'epic' && !AUTO_MERGE
    ? ` — auto_merge is set but ${mode} targets the integration branch directly, so it does not apply`
    : '');
console.log(
  `sentinel: ${CFG_VALID ? cfg.sentinel : 'off'} | auto-merge: ${AUTO_MERGE ? `epic (ticket PRs → their base; ${DEFAULT_BRANCH} stays a human merge)` : 'off (every merge is a human action)'}` +
  autoMergeNote
);
if (cfg.gsd.base_branch) {
  console.log(`note: integrating into "${cfg.gsd.base_branch}" per git.base_branch — pass it to epic-branch.sh as the base ref`);
}

const buckets = {};
for (const [id, s] of Object.entries(state)) {
  if (controllerTickets.has(id)) continue;
  let b = s.status;
  if (s.status === 'pending') b = s.ready ? 'ready' : 'blocked';
  else if (s.status === 'branched') b = s.ready ? 'branched-needs-pr' : 'blocked';
  (buckets[b] ??= []).push(id);
}
const repoTag = (id) => (state[id].repo ? `${id}@${state[id].repo}` : id);
for (const b of ['ready', 'branched-needs-pr', 'blocked', 'pr-open', 'merged']) {
  if (buckets[b]) console.log(`${b}: ${buckets[b].map(repoTag).join(', ')}`);
}
for (const [id, s] of Object.entries(state)) {
  if (s.blocked_by) {
    const why = s.blocked_by.map((d) => `${d} (${(s.blocked_reasons || {})[d] || 'blocked'})`).join('; ');
    console.log(`  ${id} ← awaiting ${why}`);
  }
}

// epic branches: existence + integration PR + how far ahead of the default
// branch, per repo (a phase that spans repos integrates once per repo)
if (mode === 'epic-stacked') {
  for (const info of Object.values(epicInfo)) {
    const where = info.repo ? ` [${info.repo}]` : '';
    const prPart = info.pr
      ? `PR #${info.pr.number} ${info.pr.state.toLowerCase()}${info.pr.isDraft ? ' (draft)' : ''}`
      : (info.exists && info.ahead !== 0 ? 'no epic PR yet' : 'not started');
    // Never print a count that was not measured: `${info.ahead} ahead of main`
    // rendered an unobserved state as "null ahead of", which reads to a person
    // exactly like "nothing left to land" — the same collapse the tri-state above
    const aheadPart = !info.exists
      ? 'not created'
      : (info.ahead === null
        ? `integration state unknown (${info.landed_reason}) — cross-phase dependents parked, retried next sync`
        : `${info.ahead} ahead of ${info.base}`);
    console.log(`epic phase ${info.phase}${where}: ${info.branch} — ${aheadPart}, ${prPart}${info.pr?.state === 'OPEN' ? `, architecture=${info.architecture.status}${info.architecture.required ? (info.authenticated_architecture ? ' (authenticated)' : ' (review owed)') : ''}` : ''}`);
    printMissingEpicPr(info);
  }
}

// foreign repos: tracked either way, but only DRIVABLE when the run knows where
// the local checkout is (worktrees and git are local operations)
for (const repo of REPO_IDS) {
  if (!repo) continue;
  const n = Object.values(tickets).filter((t) => repoOf(t) === repo).length;
  const resolution = localResolutions.get(repo);
  if (!resolution.executable) {
    console.log(`⚠ repo ${repo} holds ${n} ticket(s) but is track-only — ${resolution.reason}; without an executable checkout the conveyor can only TRACK them`);
  } else {
    console.log(`repo ${repo}: ${n} ticket(s), checkout ${resolution.repository_root}`);
  }
}

// stale warnings: the conveyor's tail (merge/review by humans) is where time
// silently disappears — surface it on every cold start
for (const [id, s] of Object.entries(state)) {
  if (s.status !== 'pr-open') continue;
  if (s.mergeable_since && ageH(s.mergeable_since) >= cfg.stale_merge_hours) {
    const qualifier = s.mergeable_since_is_floor ? ' (no local history — measured from PR creation)' : '';
    console.log(`⚠ stale: ${id} PR #${s.pr} approved+green — awaiting merge for ${ageLabel(s.mergeable_since)}${qualifier}`);
  } else if (s.draft && ageH(s.since) >= cfg.stale_draft_hours) {
    console.log(`⚠ stale: ${id} PR #${s.pr} still a draft for ${ageLabel(s.since)}`);
  }
  if (s.checks && s.checks.none_reported) {
    console.log(`⚠ ${id} PR #${s.pr}: no CI checks reported — "green" here means "nothing to run", confirm that is expected`);
  }
  // The fourth state gets its OWN line, and the two must not share one: this
  // warning used to be the no-CI one with `(${note})` appended, which told a
  // reader that a 503 meant "nothing to run" and asked them to confirm it.
  // Nobody confirms a reading that did not happen — the note names the cause and
  // the next sync looks again, so the line says that instead.
  if (s.checks && s.checks.unavailable) {
    console.log(`⚠ ${id} PR #${s.pr}: check state UNREADABLE this sync (${s.checks.note || 'gh pr checks did not answer'}) — not "no checks" and not green; the next sync reads again`);
  }
}
for (const [id, s] of Object.entries(state)) {
  if (skippedLanded.has(id)) continue;
  if (s.pr_branch) {
    console.log(`⚠ branch drift: ${id} is bound to PR #${s.pr} (PR head ${s.pr_branch} ≠ canonical ${s.branch})`);
  }
  if (s.status === 'merged' && !s.reapable) {
    const b = s.reap_blocked_by;
    if (b.listing_complete === false) {
      console.log(`⚠ ${id} is merged but NOT reapable — the current open PR listing was unavailable or truncated. Refresh state before deleting ${s.branch}.`);
    } else {
      console.log(`⚠ ${id} is merged but NOT reapable — open PRs still depend on its branch (from: ${b.open_from_branch.join(', ') || 'none'}; onto: ${b.open_onto_branch.join(', ') || 'none'}). Retarget them before deleting ${s.branch}.`);
    }
  }
}

// ── the actionable front and the stop verdict (front.cjs) ───────────────────
// Printed last because it is the only line that decides whether the run may
// end. Prose could not hold this rule: runs serialized on a CI watch and called
// it a fixpoint while a dozen tickets were executable.
if (runParked.length) console.log(`parked by this run: ${runParked.join(', ')}`);
if (runScope) {
  const inScope = new Set(runScope);
  const outside = Object.keys(state).filter(id => !inScope.has(id) && !controllerTickets.has(id) && state[id].status !== 'merged');
  if (outside.length) console.log(`outside this run: ${outside.join(', ')}`);
}
for (const line of formatFront(front)) console.log(line);
console.log(
  `wrote .planning/graph/delivery-state.json, delivery-state.yaml, delivery-front.json ` +
  `and delivery-state-meta.json (snapshot generation ${published.generation})${gsdSyncSummary}`
);

}

async function main(argv) {
  if (argv.includes('--scope') && (argv.includes('--epic-binding') || process.env.SHIPYARD_EPIC_BINDING)) {
    throw new Error('--scope does not combine with an epic binding');
  }
  const graphSelection = require('./gsd-sync.cjs').resolveSyncGraph(argv);
  const owner = syncOwner(graphSelection.dir, argv);
  const inherited = Number(process.env[SYNC_DEADLINE_ENV]);
  if (!owner) return syncState(argv, graphSelection, Infinity);
  const guard = epicProcessLockDir(owner.graph_dir, owner.phase);
  if (Number.isFinite(inherited) && isScopedChild(guard)) return syncState(argv, graphSelection, inherited);
  if (!argv.includes('--graph')) argv = [...argv, '--graph', graphSelection.dir];
  const result = await runScopedStateSync(graphSelection.dir, argv, Date.now() + 10 * 60_000);
  if (result.stdout) process.stdout.write(result.stdout);
  if (!result.ok) throw new Error(`${result.stage}: ${diagnostic(result)}`);
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(`state-sync: ${error.message}`);
  process.exitCode = 1;
});
