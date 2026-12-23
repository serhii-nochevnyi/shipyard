#!/usr/bin/env node
'use strict';

// THE `gate_status:` TRAILER — one writer, one reader, and a verdict bound to
// the diff it judged.
//
//   gate-trailer.cjs write <pr> [--repo owner/name] --arch-review conform
//        --drift-check <fresh|skipped> --degenerate-green <clean|N|skipped>
//        [--checks green] [--base-tree <40-hex>]
//   gate-trailer.cjs carry <ticket> --pr <n> [--repo owner/name]
//        --from <judged-head> --to <new-head> [--worktree <path>] [--json]
//
// WHY A SCRIPT. The trailer IS the merge gate: `sentinel.cjs merge` refuses
// without it. It was assembled by hand in two prompts (`deliver.md`,
// `pr-sentinel.md`) via `gh pr edit --body`, which left four defects that no
// amount of prose could hold:
//
//   1. IT NAMED NO DIFF. The sequence that costs the most is ordinary: record
//      the verdict → undraft → a bot review lands on the now-undrafted PR →
//      review-fix pushes → CI goes green again → the untouched trailer still
//      reads `conform`, and the guard lands a diff arch-review never saw. It
//      happened on PR #31 and twice more after it; the guards were stripping the
//      trailer by hand to force a re-review. So the trailer now carries
//      `head=<sha>` and every reader treats a trailer for another head as
//      ABSENT.
//   2. A HAND-ASSEMBLED BODY GROWS A SECOND TRAILER LINE, which hides the
//      verdict above it (the reader takes the LAST one). That failure mode has
//      its own test; here it cannot happen — every existing `gate_status:` line
//      is stripped before the new one is appended, so a body carries exactly one
//      and it never has a stale head underneath.
//   3. "WRITING IT WHILE A THREAD IS OPEN IS FALSIFYING THE GATE" was a
//      sentence. It is now a refusal.
//   4. IT ACCEPTED WHAT ITS OWN USAGE DOES NOT NAME. The four keys took any
//      string, so `--arch-review confrom` recorded a verdict no reader counts,
//      and a misspelt `--rep` wrote the trailer onto a same-numbered PR in
//      another repository. The vocabulary is enforced below, at exit 2 and
//      before any `gh` call — the single writer of the gate must not accept
//      input its own usage does not document. A usage naming each flag ONCE is
//      part of that contract, so a duplicate is refused rather than half-read:
//      the first-occurrence lookup that preceded it dropped the later `--repo`
//      in silence, which is the misroute again with no misspelling to spot.
//
// The three readers (`state-sync.cjs`, `sentinel.cjs`, `front.cjs`) had three
// copies of the parser and two of the conform test. The parser, the
// classification and its words live here and are imported, because a rule the
// board and the guard must agree on cannot be held by two texts happening to
// match — the board must never offer what the guard refuses.
//
// AND A VERDICT SURVIVES A HEAD MOVE IT PROVABLY COVERS (`carry`, ADR-006 D2).
// The head binding above is correct and it made a `base-merge` cost a full
// re-judgement even when the merge changed nothing: measured on T-25-05, the
// same tree object and the same diff against the new base, re-judged at ~150k
// tokens — 42% of that ticket's cost, once per cascade step per ticket.
//
//
// So the trailer records `base_tree=` beside `head=`. A TREE, never a branch
// name: the old base branch gets reaped, and a rule that recomputes
// `mergebase(<old base>, …)` dies with it, while a tree sha is immortal. Absent
// proof is not proof — a trailer with no `base_tree` never carries, which is the
// backwards-compatible direction and the one a later reader will be tempted to
// relax.

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

// The invocation the two command docs name. Exported so a test can pin the docs
// against the script instead of against a copy of its usage.
const USAGE = 'gate-trailer.cjs write <pr> [--repo owner/name] --arch-review conform '
  + '--drift-check <fresh|skipped> --degenerate-green <clean|N|skipped> [--checks green] '
  + '[--base-tree <40-hex>] [--graph <dir> --ticket <ticket> --duty <id>]';
// The carry has its own usage because it has its own caller: `base-merge.cjs`,
// which is the only thing in the conveyor that moves a head WITHOUT adding
// content and therefore the only place a carry can be proved.
const CARRY_USAGE = 'gate-trailer.cjs carry <ticket> --pr <n> [--repo owner/name] '
  + '--from <judged-head> --to <new-head> [--from-base <ref>] [--to-base <ref>] '
  + '[--graph <dir>] [--worktree <path>] [--json]';

// A tree object, in full. Both directions of the proof compare object
// identities, so an abbreviation is not a weaker proof — it is no proof at all,
// and a reader cannot lengthen one. Refused on write and on read.
const TREE_SHA = /^[0-9a-f]{40}$/i;

// ── the reader, shared by state-sync, sentinel and front ────────────────────

// The LAST line starting with `gate_status:` wins: a re-verdict appends, so the
// newest line is the current one. Parts with no `=` are dropped rather than
// recorded with an empty value — that is the shape a hand-written trailer takes,
// and `null` (not `{}`) means "this body carries no verdict at all", which is
// what state-sync stores against.
function parseGate(body) {
  const line = String(body || '').split('\n').reverse().find((l) => /^\s*gate_status:/i.test(l));
  if (!line) return null;
  const out = {};
  for (const part of line.replace(/^\s*gate_status:/i, '').split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return Object.keys(out).length ? out : null;
}

// An absent head and an empty one are the same fact. gh omits the field, a stub
// prints `""`, a hand-written trailer says `head=` — all three mean "no head".
const normSha = (v) => String(v == null ? '' : v).trim().toLowerCase();
const shortSha = (v) => (normSha(v) ? normSha(v).slice(0, 7) : '(none)');

/**
 * WHICH of the four states the architecture verdict is in, for one PR.
 *
 *   conform    — recorded, and about the diff that is on the branch now.
 *   unrecorded — no `arch-review=conform` in the body at all.
 *   stale      — recorded for a DIFFERENT head: something was pushed after the
 *                verdict, so the verdict is owed again.
 *   unbound    — recorded with no head, on a board that knows the head. A
 *                trailer written by the previous release; nothing can say which
 *                diff it covered, so it does not count.
 *
 * The classification is exported rather than each caller sniffing the `why`
 * string, because the three readers must agree on the STATE while phrasing
 * their own remedy (the board says what is owed, the guard says why it refuses).
 *
 * `headSha` is the head to measure against: the board's `state[id].head_sha` for
 * the cached readers, the LIVE `headRefOid` for the merge gate — the merge must
 * not trust a snapshot that is minutes old.
 *
 * Exact comparison, deliberately: a short-sha trailer counts as `stale` and
 * costs one re-review, which self-heals the moment arch-review writes again (the
 * writer always records the full oid). Prefix tolerance would be the fail-OPEN
 * direction on the one gate that decides what lands.
 */
function gateKind(gate, headSha) {
  const g = gate || {};
  if (String(g['arch-review'] || '').toLowerCase() !== 'conform') return 'unrecorded';
  const judged = normSha(g.head);
  const live = normSha(headSha);
  // Neither side knows a head: a trailer written by the previous release on a
  // board synced by it. There is nothing to compare, so the verdict stands —
  // this is the only direction backwards compatibility runs in, and it bites
  // only a PR verdicted before the upgrade and not merged before it.
  if (!judged && !live) return 'conform';
  if (!judged) return 'unbound';
  return judged === live ? 'conform' : 'stale';
}

// Is the architecture verdict recorded AND still about the diff on the branch?
const gateConform = (gate, headSha) => gateKind(gate, headSha) === 'conform';

/**
 * WHY the verdict does not count, as a DIAGNOSIS with no remedy attached —
 * callers append their own, and they differ (record a verdict / re-judge this
 * head / land it). Returns null when it is conform.
 */
function gateWhy(gate, headSha) {
  const kind = gateKind(gate, headSha);
  if (kind === 'conform') return null;
  if (kind === 'unrecorded') return 'no `gate_status: arch-review=conform` trailer';
  if (kind === 'unbound') {
    return 'the conform trailer carries no head — it predates head binding, and the PR is at '
      + shortSha(headSha);
  }
  return `the conform trailer is for ${shortSha((gate || {}).head)}, the PR is at ${shortSha(headSha)}`;
}

const STATUS_CONTEXT = 'merge-gate';
const STATUS_MAX = 140;

function githubEnvironment() {
  const env = { ...process.env, GH_HOST: 'github.com' };
  delete env.GH_REPO;
  return env;
}
const apiBase = (repo) => (repo ? `repos/${repo}` : 'repos/{owner}/{repo}');

// @contract: a merge-gate status is a verdict about the sha it sits on, so head= is that sha.
function gateFromStatus(status, sha) {
  if (!status) return null;
  const head = normSha(sha);
  if (String(status.state || '').toLowerCase() !== 'success') return { status: status.state || null, head };
  return { ...(parseGate(`gate_status: ${status.description || ''}`) || {}), head };
}

// @invariant: the newest merge-gate status on sha wins; the body trailer is read only when none exists.
function readGate({ repo, sha, body, cwd } = {}) {
  const head = normSha(sha);
  if (!head) return parseGate(body);
  const r = spawnSync('gh', ['api', `${apiBase(repo)}/commits/${head}/statuses`],
    { encoding: 'utf8', env: githubEnvironment(), ...(cwd ? { cwd } : {}) });
  let rows = null;
  if (r.status === 0) {
    try { rows = JSON.parse(r.stdout); } catch { rows = null; }
  }
  if (!Array.isArray(rows)) return parseGate(body);
  const newest = rows.find((s) => s && s.context === STATUS_CONTEXT);
  return newest ? gateFromStatus(newest, head) : parseGate(body);
}

function recordArchitectureCompletion(epic, result, dispatchId) {
  const member = epic.liveRepair();
  if (result.verdict !== 'conform') return;
  const { requireFact } = require('./base-merge.cjs');
  requireFact(result.pr === member.pr && result.head === member.head_oid && TREE_SHA.test(result.base_tree)
    && dispatchId === epic.dispatchId, 'the authenticated architecture result differs from the native duty');
  epic.fence(['native'], entry => {
    requireFact(entry.native_dispatch?.dispatch_id === dispatchId, 'the native architecture dispatch changed');
    entry.native_dispatch.architecture_status = { dispatch_id: dispatchId, base_tree: result.base_tree };
  });
}

function legacyGateAuthority({ cwd, graphDir, repo, pr, description }) {
  const { bindEpic, bindRemotePrTarget, createRunController, legacyStatusIntent } = require('./run-controller.cjs');
  const { livePull, requireFact } = require('./base-merge.cjs');
  const controller = createRunController();
  const live = livePull(cwd, repo, pr);
  const subject = { repo, pr, branch: live.head.ref, base: live.base.ref, baseOid: live.base.sha };
  const directory = require('./graph-dir.cjs').resolveGraphDir(graphDir ? ['--graph', graphDir] : [], cwd).dir;
  const graph = JSON.parse(fs.readFileSync(path.join(directory, 'tickets.json'), 'utf8'));
  const members = Object.entries(graph.tickets || {}).filter(([, row]) => row.branch === subject.branch
    && (!row.repo || row.repo.toLowerCase() === repo));
  const phases = [...new Set(members.length ? members.map(([, row]) => Number(row.phase))
    : Object.values(graph.tickets || {}).filter(row => row.epic === subject.branch).map(row => Number(row.phase)))];
  requireFact(members.length <= 1 && phases.length === 1 && Number.isSafeInteger(phases[0]),
    'legacy architecture status requires a uniquely identified graph target');
  const phase = phases[0];
  const scope = bindEpic({ graphDir: directory, phase });
  const target = bindRemotePrTarget({ repo, number: pr, branch: subject.branch, relatedBranches: [subject.base],
    ...(members.length ? { ticket: members[0][0] } : {}) });
  const revision = { repo, number: pr, head: live.head.sha, base: subject.base, baseOid: subject.baseOid };
  let retryOf;
  let intent = legacyStatusIntent(revision, description);
  for (;;) {
    const claim = controller.readEffect(scope, intent).claim;
    if (claim?.status !== 'settled' || claim.settlement?.disposition !== 'not_applied'
        || claim.operation.details.status_protocol !== 1 || !claim.settlement.evidence.restart) break;
    retryOf = intent;
    intent = legacyStatusIntent(revision, description, retryOf);
  }
  function check() {
    const row = livePull(cwd, repo, pr);
    requireFact(row.head.ref === subject.branch && row.head.sha === live.head.sha
      && row.base.ref === subject.base && row.base.sha === subject.baseOid, 'live duty PR head or base changed');
    const selected = controller.lookupReviewerTarget({ repo, number: pr, branch: subject.branch, head: live.head.sha,
      base: subject.base, baseOid: subject.baseOid, title: row.title, body: row.body },
    { owner: scope, id: intent, action: 'architecture-status' });
    requireFact(selected.status === 'legacy', 'protected PR mutation requires its current member duty and graph');
  }
  check();
  return { live, subject, controller, check, scope, target, intent, retryOf, directory, phase };
}

async function postLegacyGate({ authority, before, observe, description, cwd, args, verifyReview }) {
  const { digest, runEffectCommand } = require('./run-controller.cjs');
  const { requireFact } = require('./base-merge.cjs');
  const { controller, scope, target, intent, retryOf, live, subject, directory, phase } = authority;
  const head = live.head.sha;
  const readClaim = () => controller.readEffect(scope, intent).claim;
  const matches = row => row?.state === 'success' && row.description === description;
  const hasId = row => Number.isSafeInteger(row?.id) && row.id > 0;
  const recheck = () => { authority.check(); verifyReview(); };
  let claim = readClaim();
  if (!claim && matches(before)) return;
  if (!claim) {
    requireFact(!before || hasId(before), 'the prior merge-gate status has no exact identity');
    const marker = `${intent}-${require('node:crypto').randomBytes(16).toString('hex')}`;
    const targetUrl = `https://github.com/${subject.repo}/pull/${subject.pr}/commits/${head}?`
      + new URLSearchParams({ shipyard_status: marker, base: subject.baseOid });
    claim = controller.reserveEffect(scope, { intentId: intent, target, action: 'architecture-status',
      head, base: subject.baseOid, details: { description, pr: subject.pr, repo: subject.repo, submitter_pid: process.pid,
        baseline: before?.id ?? null, status_protocol: 1, target_url: targetUrl, ...(retryOf && { retry_of: retryOf }) } }).claim;
  }
  const details = claim.operation.details;
  const targetUrl = details.target_url;
  const matchesPinned = row => matches(row) && hasId(row) && row.target_url === targetUrl;
  if (claim.status === 'settled') {
    requireFact(claim.settlement?.disposition === 'applied' && (details.status_protocol === 1
      ? matchesPinned(before) && before.id === claim.settlement.evidence.status_id
      : matches(before)), 'the confirmed architecture status changed');
    return;
  }
  requireFact(claim.status === 'linked' && details.status_protocol === 1 && typeof targetUrl === 'string',
    'the prior legacy status attempt lacks exact runner custody');
  const baseline = details.baseline;
  if (!claim.runner?.submitted) {
    requireFact((before?.id ?? null) === baseline, 'the current status differs from the reserved verdict baseline');
    const grant = { graphDir: directory, phase, id: intent, action: 'architecture-status' };
    await runEffectCommand('gh', [...args, '-f', `target_url=${targetUrl}`], {
      cwd, env: githubEnvironment(), grant, authorize(group) {
        recheck();
        const latest = observe();
        requireFact((latest?.id ?? null) === baseline, 'the status changed before submission');
        controller.registerLegacyStatusRunner(scope, intent, digest(claim), group);
        grant.runner = group;
      },
    });
    claim = readClaim();
  }
  recheck();
  const after = observe();
  requireFact(matchesPinned(after) && after.id !== baseline, 'the live status does not confirm the requested verdict');
  controller.settleLegacyStatus(scope, intent, digest(claim), after);
}

async function postGate({ authority, description, cwd, duty, review, verifyReview }) {
  if (description.length > STATUS_MAX) {
    throw new Error(`the status description is ${description.length} characters, over GitHub's ${STATUS_MAX}`);
  }
  const { live, subject, owner, controller } = authority;
  const { repo } = subject;
  const head = live.head.sha;
  const { effectProcessPresent, runEffectCommand } = require('./run-controller.cjs');
  const { ghProbe, requireFact } = require('./base-merge.cjs');
  const args = ['api', `repos/${repo}/statuses/${head}`, '-f', 'state=success',
    '-f', `context=${STATUS_CONTEXT}`, '-f', `description=${description}`];
  const targetUrl = `https://github.com/${repo}/pull/${subject.pr}/commits/${head}?`
    + new URLSearchParams({ shipyard_review: review.dispatch_id, base: subject.baseOid });
  const observe = () => {
    const rows = JSON.parse(ghProbe(cwd, ['api', `repos/${repo}/commits/${head}/statuses`]));
    requireFact(Array.isArray(rows) && rows.every(row => typeof row?.context === 'string'), 'current status evidence is unreadable');
    return rows.find(row => row.context === STATUS_CONTEXT);
  };
  const matches = row => row?.state === 'success' && row.description === description && row.target_url === targetUrl;
  const before = observe();
  authority.check();
  verifyReview();
  if (!owner) {
    return postLegacyGate({ authority, before, observe, description, cwd, args, verifyReview });
  }
  args.push('-f', `target_url=${targetUrl}`);

  const attempt = { pr: subject.pr, repo, head, base: subject.base, base_oid: subject.baseOid, description,
    dispatch_id: review.dispatch_id, target_url: targetUrl };
  const eligible = (row, baseline) => matches(row) && Number.isSafeInteger(row.id) && row.id !== baseline;
  let submit = false;
  let baseline;
  const change = fn => controller.updateEpic(owner, (checkpoint, epic) => {
    requireFact(epic.mode === 'active' || epic.mode === 'legacy' && epic.restart?.stage === 'complete',
      'the current owner cannot write this architecture status');
    checkpoint.recovery.trailers ??= {};
    const previous = checkpoint.recovery.trailers[duty];
    requireFact(!previous || Object.keys(attempt).every(key => previous[key] === attempt[key]),
      'this duty already names a different verdict or PR');
    checkpoint.recovery.trailers[duty] = fn(previous);
  });
  change(previous => {
    requireFact(!previous?.group || !effectProcessPresent(-previous.group), 'the prior verdict writer is still live');
    requireFact(!previous?.pid || previous.pid === process.pid || !effectProcessPresent(previous.pid),
      'the prior verdict runner is still live');
    if (before) requireFact(Number.isSafeInteger(before.id), 'the prior merge-gate status has no exact identity');
    baseline = previous ? previous.baseline : before?.id ?? null;
    if (previous?.confirmed) {
      requireFact(matches(before) && before.id === previous.status_id, 'the confirmed architecture status changed');
      return previous;
    }
    if (previous && eligible(before, baseline)) return { ...attempt, baseline, confirmed: true, status_id: before.id };
    requireFact((before?.id ?? null) === baseline, 'the current status differs from the reserved verdict baseline');
    submit = true;
    return { ...attempt, baseline, pid: process.pid };
  });
  if (submit) {
    await runEffectCommand('gh', args, { cwd, env: githubEnvironment(), authorize(group) {
      authority.check();
      verifyReview();
      const last = observe();
      requireFact((last?.id ?? null) === baseline, 'the status changed before submission');
      change(previous => {
        requireFact(previous?.pid === process.pid && !previous?.group, 'the verdict runner changed');
        return { ...previous, group };
      });
    } });
  }
  const after = observe();
  requireFact(eligible(after, baseline), 'the live status does not confirm the requested verdict');
  authority.check();
  verifyReview();
  change(previous => {
    requireFact(!previous.confirmed || previous.status_id === after.id, 'the confirmed architecture status changed');
    return { ...attempt, baseline, confirmed: true, status_id: after.id };
  });
}

function verifyCurrentReviews({ pr, repo = null, worktreePath = process.cwd(), graphDir, getPullRequest }) {
  const { execFileSync } = require('node:child_process');
  const execGitHub = (file, args, options) => execFileSync(file, args, { ...options, env: githubEnvironment() });
  const read = () => getPullRequest ? getPullRequest({ pr, repo, worktree: worktreePath }) : JSON.parse(execGitHub('gh',
    ['pr', 'view', String(pr), ...(repo ? ['--repo', repo] : []), '--json', 'number,state,headRefName,headRefOid,baseRefName,baseRefOid'],
    { cwd: worktreePath, encoding: 'utf8', timeout: 30000, maxBuffer: 65536 }));
  const live = read();
  if (live.number !== pr || live.state !== 'OPEN' || !TREE_SHA.test(live.headRefOid || '')
      || !TREE_SHA.test(live.baseRefOid || '') || typeof live.baseRefName !== 'string' || typeof live.headRefName !== 'string')
    throw new Error('live current review PR identity is incomplete');
  const target = require('./architecture-target.cjs');
  const resolveTarget = () => target.resolveIntegrationBranch({ projectRoot: worktreePath, repo, exec: execGitHub });
  const integrationBranch = resolveTarget();
  const architecture = target.architectureTarget({ base: live.baseRefName, integrationBranch });
  if (!architecture.required) return { architecture: { ...architecture, ready: true, pr, head: live.headRefOid } };
  const directory = graphDir || require('node:path').join(worktreePath, '.planning/graph');
  const fs = require('node:fs'), path = require('node:path');
  const membership = () => ['tickets.json', 'delivery-state.json'].map(name => {
    const file = path.join(directory, name);
    if (!fs.existsSync(file)) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024)
      throw new Error('current complete membership is unavailable or over its bound');
    return fs.readFileSync(file).toString('base64');
  });
  const before = membership();
  const subject = { worktreePath, graphDir, repo, pr, head: live.headRefOid, headBranch: live.headRefName,
    baseName: live.baseRefName, baseCommit: live.baseRefOid };
  const authority = require('./role-artifact.cjs');
  let verdict = null;
  try { verdict = authority.currentArchitectureVerdict(subject); } catch {}
  const after = read();
  const fields = ['number', 'state', 'headRefName', 'headRefOid', 'baseRefName', 'baseRefOid'];
  const unchanged = fields.every(field => after[field] === live[field])
    && JSON.stringify(before) === JSON.stringify(membership())
    && integrationBranch === resolveTarget();
  if (!unchanged) verdict = null;
  return { architecture: { ...architecture, ready: !!verdict, pr, head: live.headRefOid,
    base_commit: live.baseRefOid, verdict } };
}

function verifyArchitectureTarget(input) { return verifyCurrentReviews(input).architecture; }

module.exports = {
  recordArchitectureCompletion,
  verifyArchitectureTarget,
  verifyCurrentReviews,
  USAGE, CARRY_USAGE, TREE_SHA, STATUS_CONTEXT, STATUS_MAX,
  currentArchitectureVerdict: input => require('./role-artifact.cjs').currentArchitectureVerdict(input),
  parseGate, gateKind, gateConform, gateWhy, shortSha, gateFromStatus, readGate,
};

// ── write: the only thing that composes a trailer ───────────────────────────
// Behind require.main because front.cjs imports this file (and sentinel.cjs
// imports front.cjs): a module that parsed argv at load would exit inside its
// own readers.
if (require.main === module) {
  const argv = process.argv.slice(2);

  const die = (msg, code = 1) => {
    console.error(`gate-trailer: ${msg}`);
    process.exit(code);
  };

  // THE VOCABULARY, AS CODE. `flag()` checks only that a value exists and does
  // not itself start with `--`, which left every one of the four keys accepting
  // any string and writing it into the trailer verbatim. The gate is fail-CLOSED
  // on that axis — `gateKind` compares against `conform`, so a typo reads as
  // `unrecorded` and costs one extra arch-review, never a merge — but a single
  // writer whose accepted input is wider than its own USAGE is a contract held by
  // prose, and prose rules get skipped. Two shapes, deliberately different:
  //
  //   CLOSED — a fixed set of words, compared case-insensitively BECAUSE the
  //            readers lowercase before comparing. A writer stricter than the
  //            gate it writes for would refuse a trailer the gate accepts, which
  //            is the same disagreement in the other direction.
  //   SHAPED — `--degenerate-green` carries the detector's `counts.total`, so its
  //            vocabulary is unbounded and only its shape can be stated: `clean`
  //            at zero, the count otherwise, `skipped` when the detector exited 2
  //            (`references/pr-sentinel.md`). A numeric value is legitimate.
  const CLOSED = {
    'arch-review': {
      allowed: ['conform'],
      why: 'a `violation` or `adr-outdated` verdict ENDS the action — the fixer pushes, or the '
        + 'ticket is escalated — and no trailer is written at all (references/pr-sentinel.md), '
        + 'so nothing may ever record a non-conform verdict through this script',
    },
    'drift-check': {
      allowed: ['fresh', 'skipped'],
      why: 'a `drifted` ticket is parked before it is executed, so it has no PR to record against',
    },
    checks: { allowed: ['green'], why: 'the trailer is only ever written on a green PR' },
  };
  const DEGENERATE_GREEN = /^(?:clean|skipped|\d+)$/i;

  const closed = (name, value) => {
    const { allowed, why } = CLOSED[name];
    if (allowed.includes(String(value).toLowerCase())) return value;
    die(`--${name} does not accept "${value}" — expected `
      + `${allowed.map((v) => `\`${v}\``).join(' or ')}; ${why}\nusage: ${USAGE}`, 2);
    return null; // unreachable: die() exits.
  };

  // ── argv, in ONE left-to-right pass, for BOTH verbs ───────────────────────
  // Every flag the writer knows. An argument outside this list is REFUSED rather
  // than ignored, because the one that matters is invisible to every reader:
  // `--rep acme/other` does not fail, it leaves `--repo` unset, and the verdict is
  // then written onto whatever repository the cwd resolves to — a same-numbered PR
  // next door. A silently misrouted trailer is worse than a typo inside one.
  //
  // The refusal above arrived as TWO passes — this scan for unknown names, plus an
  // `argv.indexOf()` lookup per flag — and each pass carried its own hole:
  //
  //   * `indexOf` takes the FIRST occurrence, so a DUPLICATE exited 0 and the
  //     later value was dropped in silence: `--checks green --checks red` wrote
  //     `checks=green`, and `--arch-review conform --arch-review violation` wrote
  //     `conform`. Fail-SAFE for the three value-checked keys, because the value
  //     that survives is the one that was validated. NOT safe for `--repo`, whose
  //     value nothing validates: `--repo a/b --repo c/d` writes to `a/b`, so a
  //     caller whose second `--repo` is the intended one records the verdict onto
  //     a same-numbered PR in another repository — the same misrouting this scan
  //     exists to stop, reached by a different door, and undetectable downstream
  //     because the trailer is well-formed and merely on the wrong PR. There is
  //     no harmless-duplicate exception: deciding harmlessness means comparing
  //     the two values and guessing which was meant.
  //   * The `i += 2` stride ASSUMED every flag takes exactly one value, an
  //     assumption held nowhere but in that literal. It is true of all five, so
  //     it admitted no invalid trailer — it mis-DIAGNOSED instead: `--repo` with
  //     no value reported `unexpected argument "conform"`, naming the NEXT flag's
  //     value, and it would refuse valid input outright the moment a flag that
  //     takes no value is added.
  //
  // So the arity lives in the loop that consumes it, and the loop is the only
  // reader of argv: a flag not followed by its value is reported against THAT
  // flag, and adding a valueless flag fails loudly at its own name here rather
  // than quietly at its neighbour's.
  //
  // Shared because there are two verbs now, and a second hand-rolled scan is how
  // the two holes above came back: one parser, one set of refusals, one place
  // arity is decided.
  function parseFlags(start, FLAGS, usage, BOOLS = []) {
    const given = new Map();
    for (let i = start; i < argv.length;) {
      const arg = String(argv[i]);
      const name = arg.startsWith('--') ? arg.slice(2) : null;
      if (name === null || !(FLAGS.includes(name) || BOOLS.includes(name))) {
        die(`unexpected argument "${arg}"\nusage: ${usage}`, 2);
      }
      if (given.has(name)) {
        die(`--${name} given more than once — the later value would be silently dropped, and for `
          + '`--repo` that means recording the verdict onto another repository\'s PR; pass it once'
          + `\nusage: ${usage}`, 2);
      }
      // Arity lives in the loop that consumes it: a flag named in BOOLS takes no
      // value, every other flag takes exactly one, and a missing value is
      // reported against the flag that is missing it rather than its neighbour's.
      if (BOOLS.includes(name)) { given.set(name, true); i += 1; continue; }
      const v = argv[i + 1];
      if (v == null || String(v).startsWith('--')) die(`--${name} needs a value\nusage: ${usage}`, 2);
      given.set(name, v);
      i += 2;
    }
    return given;
  }

  // ── which verb ────────────────────────────────────────────────────────────
  // `carry` is implemented at the foot of this block (`runCarry`, a hoisted
  // declaration) and always exits, so everything below runs only for `write`.
  if (argv[0] === 'verify') {
    const pr = Number(argv[1]);
    if (!Number.isSafeInteger(pr) || pr < 1) die('verify needs a positive PR number', 2);
    const flags = parseFlags(2, ['repo', 'graph', 'worktree'], 'gate-trailer.cjs verify <pr> [--repo owner/name] [--graph <dir>] [--worktree <path>]');
    try {
      const repo = flags.get('repo') || null;
      const worktreePath = flags.get('worktree') || process.cwd();
      const resolved = require('./graph-dir.cjs').resolveGraphDir([], worktreePath);
      const graphDir = flags.get('graph') || (resolved.how === 'none' ? null : resolved.dir);
      let live;
      const getPullRequest = () => {
        live = JSON.parse(require('node:child_process').execFileSync('gh', ['pr', 'view', String(pr),
          ...(repo ? ['--repo', repo] : []), '--json', 'number,state,headRefName,headRefOid,baseRefName,baseRefOid'],
        { cwd: worktreePath, encoding: 'utf8', timeout: 30000, maxBuffer: 65536 }));
        return live;
      };
      const checked = verifyArchitectureTarget({ pr, repo, graphDir: flags.get('graph'), worktreePath, getPullRequest });
      const codeReview = require('./phase-code-review.cjs').verifyCodeReview({ live, repo, worktree: worktreePath, graphDir });
      console.log(JSON.stringify({ ...checked, code_review: codeReview }));
      process.exit(checked.ready && (!codeReview || codeReview.ok) ? 0 : 1);
    } catch (error) { die(error.message); }
  }
  if (argv[0] === 'carry') runCarry();
  if (argv[0] !== 'write') {
    die(`unknown command "${argv[0] || ''}"\nusage: ${USAGE}\n   or: ${CARRY_USAGE}`, 2);
  }
  const pr = Number(argv[1]);
  if (!Number.isInteger(pr) || pr <= 0) die(`write needs a PR number\nusage: ${USAGE}`, 2);

  const given = parseFlags(
    2, ['repo', 'arch-review', 'drift-check', 'degenerate-green', 'checks', 'base-tree', 'graph', 'ticket', 'duty'], USAGE
  );
  const flag = (name) => (given.has(name) ? given.get(name) : null);

  // Values are validated HERE, ahead of every `gh` call: a usage error must cost
  // no network round trip, and must never be discovered between reading the body
  // and writing it back.
  let repo = flag('repo');
  const repoArg = repo ? ['--repo', repo] : [];
  const archReview = flag('arch-review');
  if (!archReview) die(`--arch-review is required (the verdict IS the gate)\nusage: ${USAGE}`, 2);
  closed('arch-review', archReview);
  const driftCheck = flag('drift-check');
  if (!driftCheck) die(`--drift-check is required\nusage: ${USAGE}`, 2);
  closed('drift-check', driftCheck);
  const degenerateGreen = flag('degenerate-green');
  if (!degenerateGreen) die(`--degenerate-green is required\nusage: ${USAGE}`, 2);
  if (!DEGENERATE_GREEN.test(degenerateGreen)) {
    die(`--degenerate-green does not accept "${degenerateGreen}" — expected \`clean\`, \`skipped\`, or `
      + `the detector's finding count (a non-negative integer)\nusage: ${USAGE}`, 2);
  }
  // The trailer is only ever written on a green PR, so `green` is the default
  // rather than a thing every caller has to remember to say.
  const checks = closed('checks', flag('checks') || 'green');
  // THE BASE THE VERDICT WAS RENDERED AGAINST, as the tree of the merge base.
  // Optional, because the guard's pinned invocation does not pass it yet and a
  // trailer without it must keep reading exactly as it did — but a value that
  // is not a full tree object is refused rather than recorded: `carry` compares
  // object identities, and an abbreviation is not a weaker proof, it is none.
  // What must never happen is a base_tree nobody measured, so there is no
  // default and no fallback that computes one here: the judge measured it, the
  // judge reports it (references/arch-review.md).
  const baseTree = flag('base-tree');
  if (baseTree !== null && !TREE_SHA.test(String(baseTree).trim())) {
    die(`--base-tree does not accept "${baseTree}" — expected the full forty hex characters of a `
      + 'tree object (`git rev-parse "$(git merge-base <base> <head>)^{tree}"`); a reader cannot '
      + `lengthen an abbreviation, and the carry compares object identities\nusage: ${USAGE}`, 2);
  }

  // The live PR: the body to rewrite and the head the verdict is about. A head
  // the writer cannot read is fatal — writing a head-less trailer would have
  // this script manufacture the very legacy shape the readers fail closed on.
  const view = spawnSync('gh', ['pr', 'view', String(pr), ...repoArg, '--json', 'body,headRefOid,headRefName,baseRefName,baseRefOid,number,state'],
    { encoding: 'utf8', env: githubEnvironment() });
  if (view.status !== 0) {
    die(`gh pr view ${pr} failed: ${(view.stderr || '').trim() || `exit ${view.status}`}`);
  }
  let live = {};
  try { live = JSON.parse(view.stdout); } catch (e) { die(`gh pr view returned unparseable JSON (${e.message})`); }
  const head = normSha(live.headRefOid);
  if (!head) die(`PR #${pr} reports no headRefOid — refusing to write a trailer that names no diff`);

  let architecture;
  try { architecture = verifyArchitectureTarget({ pr, repo, graphDir: flag('graph') || undefined }); }
  catch (error) { die(error.message); }
  if (!architecture.required) {
    console.log(JSON.stringify(architecture));
    process.exit(0);
  }
  if (!architecture.ready || (archReview === 'conform' && architecture.verdict?.verdict !== 'conform'))
    die('integration target requires a current authenticated complete architecture artifact');

  // Refusing on an open thread is the rule `pr-sentinel.md` could only state:
  // a verdict recorded over unanswered review feedback is a falsified gate.
  // Unreadable threads refuse too — the merge gate is fail-closed here and the
  // writer must not be the softer of the two.
  const threads = spawnSync('node', [path.join(__dirname, 'reviewers.cjs'), 'unresolved', String(pr), ...repoArg], { encoding: 'utf8' });
  if (threads.status !== 0) {
    die(`could not read the review threads (reviewers.cjs unresolved exited ${threads.status}) — refusing to write blind`);
  }
  let unresolved = null;
  try { unresolved = JSON.parse(threads.stdout).unresolved_count; } catch { unresolved = null; }
  if (typeof unresolved !== 'number') die('review threads unreadable — refusing to write blind');
  if (unresolved > 0) {
    die(`${unresolved} unresolved review thread(s) — recording the verdict now would falsify the gate; `
      + 'service them first (fix or reply with reasoning, then RESOLVE each one)');
  }

  const description = `arch-review=${archReview}, drift-check=${driftCheck}, `
    + `degenerate-green=${degenerateGreen}, checks=${checks}`
    + (baseTree ? `, base_tree=${normSha(baseTree)}` : '');
  const { dutyContext, ghProbe, gitProbe, requireFact } = require('./base-merge.cjs');
  const review = architecture.verdict;
  const architectureRepo = repo;
  const verifyReview = () => {
    const current = verifyArchitectureTarget({ pr, repo: architectureRepo, graphDir: flag('graph') || undefined });
    requireFact(review?.authenticated === true && typeof review.dispatch_id === 'string'
      && current.required && current.ready && current.verdict?.dispatch_id === review.dispatch_id
      && current.head === head && current.base_commit === live.baseRefOid && current.target === live.baseRefName,
    'current authenticated architecture review changed before publication');
  };
  let authority;
  try {
    if (!repo) repo = JSON.parse(ghProbe(process.cwd(), ['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new Error('the actual GitHub repository is unknown');
    repo = repo.toLowerCase();
    verifyReview();
    if (baseTree) {
      const mergeBase = gitProbe(process.cwd(), ['merge-base', live.baseRefOid, head]).trim();
      requireFact(gitProbe(process.cwd(), ['rev-parse', `${mergeBase}^{tree}`]).trim() === normSha(baseTree),
        'the supplied base tree differs from the authenticated architecture review');
    }
    const cwd = process.cwd();
    const graphDir = flag('graph');
    const duty = flag('duty');
    authority = !duty && !process.env.SHIPYARD_EPIC_BINDING
      ? legacyGateAuthority({ cwd, graphDir, repo, pr, description })
      : dutyContext({ cwd, graphDir, repo, pr, ticket: flag('ticket'), duty, kinds: new Set(['arch-review']), head,
        architecture: { dispatch_id: review.dispatch_id, base_tree: baseTree && normSha(baseTree) } });
  } catch (error) { die(error.message); }
  if (authority.live.head.sha !== head || authority.live.base.ref !== live.baseRefName
      || authority.live.base.sha !== live.baseRefOid) die('the verified verdict target changed');
  postGate({ authority, description, cwd: process.cwd(), duty: flag('duty'), review, verifyReview }).then(() => {
    console.log(JSON.stringify({ pr, head, context: STATUS_CONTEXT, description, unresolved }, null, 2));
  }).catch(error => die(error.message));

  // @contract: Historical carry proofs cannot authorize a new integration head.
  function runCarry() {
    const ticket = argv[1];
    if (!ticket || String(ticket).startsWith('--')) {
      die(`carry needs a ticket id\nusage: ${CARRY_USAGE}`, 2);
    }
    const given = parseFlags(2, ['repo', 'pr', 'from', 'to', 'from-base', 'to-base', 'graph', 'worktree'], CARRY_USAGE, ['json']);
    const asJson = given.has('json');
    const pr = Number(given.get('pr'));
    if (!Number.isInteger(pr) || pr <= 0) die(`carry needs --pr <n>\nusage: ${CARRY_USAGE}`, 2);
    const from = normSha(given.get('from'));
    const to = normSha(given.get('to'));
    if (!from) die(`carry needs --from <judged-head>\nusage: ${CARRY_USAGE}`, 2);
    if (!to) die(`carry needs --to <new-head>\nusage: ${CARRY_USAGE}`, 2);
    const repo = given.get('repo') || null;
    const repoArg = repo ? ['--repo', repo] : [];
    // The worktree, not the cwd: base-merge merges a worktree it was given, and
    // an agent's cwd is not necessarily that one. Defaults to the cwd so the
    // verb still works when run by hand from inside the branch.
    const worktree = path.resolve(given.get('worktree') || process.cwd());

    const git = (args) => {
      const r = spawnSync('git', ['-C', worktree, ...args], { encoding: 'utf8' });
      return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
    };
    const refuse = (reason, extra = {}) => {
      if (asJson) console.log(JSON.stringify({ ticket, pr, carried: false, carry: 're-owed', reason, ...extra }, null, 2));
      console.error(`gate-trailer: carry refused for ${ticket} — ${reason}`);
      process.exit(1);
    };

    const treeOf = (sha) => {
      const r = git(['rev-parse', '--verify', '-q', `${sha}^{tree}`]);
      return r.status === 0 && TREE_SHA.test(r.out) ? r.out : null;
    };
    const fromTree = treeOf(from);
    if (!fromTree) {
      refuse(`--from ${from} does not resolve to a tree in ${worktree} — nothing can be proved `
        + 'about a head this repository does not have');
    }
    const toTree = treeOf(to);
    if (!toTree) {
      refuse(`--to ${to} does not resolve to a tree in ${worktree} — nothing can be proved `
        + 'about a head this repository does not have');
    }
    const treeEqual = fromTree === toTree;
    const ancestry = git(['merge-base', '--is-ancestor', from, to]);
    if (ancestry.status !== 0) {
      refuse(`the candidate head ${shortSha(to)} is not a descendant of the judged head ${shortSha(from)} — `
        + 'the ancestry was rewritten or comes from another line, so fresh review is required');
    }

    // ── the verdict on the PR, and what it says it judged ─────────────────────
    // `cwd: worktree`, matching every git call above: without `--repo` (the
    // common same-repo case — cross-repo tickets are the only ones that pass
    // it), `gh` resolves the repo from the process cwd, which is the caller's
    // (base-merge.cjs's own cwd), not necessarily this worktree.
    const view = spawnSync('gh', ['pr', 'view', String(pr), ...repoArg, '--json', 'body,headRefOid,baseRefName,number'], { encoding: 'utf8', cwd: worktree });
    if (view.status !== 0) {
      die(`gh pr view ${pr} failed: ${(view.stderr || '').trim() || `exit ${view.status}`}`);
    }
    let live = {};
    try { live = JSON.parse(view.stdout); } catch (e) { die(`gh pr view returned unparseable JSON (${e.message})`); }
    if (live.number !== undefined && Number(live.number) !== pr) {
      refuse(`live PR identity is #${live.number}, but carry was requested for #${pr} — refusing to bind a verdict to another PR`);
    }
    const gate = readGate({ repo, sha: from, body: live.body, cwd: worktree });
    if (!gate || String(gate['arch-review'] || '').toLowerCase() !== 'conform') {
      refuse(`neither a ${STATUS_CONTEXT} status nor the PR body carries \`arch-review=conform\` — there is no `
        + 'verdict to carry, so it is owed against this head like any other');
    }
    if (normSha(gate.head) !== from) {
      refuse(`the trailer was written for ${shortSha(gate.head)}, not for ${shortSha(from)} — the `
        + 'verdict on the PR is about a third head, and re-binding it here would carry it onto a '
        + 'diff nobody judged');
    }
    // The LIVE head, not a snapshot: if something was pushed since the judgement
    // the trailer is already stale, and stale is the correct state.
    const liveHead = normSha(live.headRefOid);
    if (liveHead !== from) {
      refuse(`PR #${pr} is at ${shortSha(liveHead)}, not at the judged head ${shortSha(from)} — `
        + 'something was pushed, so the verdict is owed against that instead');
    }
    const judgedBaseTree = normSha(gate.base_tree || gate.base);
    if (!judgedBaseTree) {
      refuse('the trailer records no `base_tree=` — absent proof is not proof: nothing can say '
        + 'which base the verdict was rendered against, so nothing can show it covers this one '
        + '(have arch-review report it; see references/arch-review.md)');
    }
    if (!TREE_SHA.test(judgedBaseTree)) {
      refuse(`the trailer records base_tree=${judgedBaseTree}, which is not the full forty `
        + 'characters of a tree object — a reader cannot lengthen an abbreviation');
    }
    if (!treeOf(judgedBaseTree)) {
      refuse(`the judged base tree ${judgedBaseTree} is unreadable — the judged patch cannot be proved`);
    }
    if (!treeEqual && given.has('from-base') && treeOf(given.get('from-base')) !== judgedBaseTree) {
      refuse(`--from-base does not resolve to the recorded judged base tree ${judgedBaseTree}`);
    }

    // `origin/<base>` when it exists, for the same reason base-merge measures
    // against it: after the sentinel squash-merges a parent through the API the
    // local branch does not move (see resolveBaseRef). No fetch — the caller has
    // just done one, and a gate must not grow a network dependency of its own.
    const { resolveBaseRef } = require(path.join(__dirname, 'graph-dir.cjs'));
    const baseName = String(live.baseRefName || '').trim();
    if (!baseName) refuse(`PR #${pr} reports no base branch — the base tree cannot be measured`);
    const baseRef = resolveBaseRef(worktree, baseName);
    const mergeBase = git(['merge-base', baseRef, to]);
    if (mergeBase.status !== 0 || !mergeBase.out) {
      refuse(`no merge base between ${baseRef} and ${shortSha(to)} in ${worktree} `
        + `(${mergeBase.err || `git merge-base exited ${mergeBase.status}`})`);
    }
    const newBaseTree = treeOf(mergeBase.out);
    if (!newBaseTree) refuse(`the merge base ${shortSha(mergeBase.out)} does not resolve to a tree`);
    if (given.has('to-base') && treeOf(given.get('to-base')) !== newBaseTree) {
      refuse(`--to-base does not resolve to the new merge base tree ${newBaseTree}`);
    }
    let carryKind = 'tree-equal';
    if (treeEqual && newBaseTree !== judgedBaseTree) {
      refuse(`the BASE tree MOVED — the verdict was rendered against tree ${judgedBaseTree}, the `
        + `merge base with ${baseRef} (${shortSha(mergeBase.out)}) is tree ${newBaseTree}: the same `
        + 'code against a different base is a different diff',
      { judged_base_tree: judgedBaseTree, new_base_tree: newBaseTree, base_ref: baseRef });
    }
    if (!treeEqual) {
      // @invariant: candidate paths are owned and their blobs equal the judged head.
      const { parse: parseDecl, owns } = require(path.join(__dirname, 'path-owner.cjs'));
      const { resolveGraphDir, declaredFiles } = require(path.join(__dirname, 'graph-dir.cjs'));
      const graph = given.get('graph') || resolveGraphDir([], worktree).dir;
      let declared;
      try {
        const rows = JSON.parse(fs.readFileSync(path.join(graph, 'tickets.json'), 'utf8')).tickets;
        declared = declaredFiles(rows && rows[ticket], ticket, graph);
      } catch {}
      if (!Array.isArray(declared) || !declared.length || declared.some((d) => parseDecl(d).error)) {
        refuse(`the head tree MOVED — ${shortSha(from)} is tree ${fromTree}, ${shortSha(to)} is tree ${toTree}; `
          + 'ticket files_modified is unreadable or invalid — path ownership cannot be proved');
      }
      const names = (baseTree, headTree) => {
        const r = git(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseTree, headTree]);
        if (r.status !== 0) return null;
        return r.out ? r.out.split('\0').filter(Boolean) : [];
      };
      const judgedPaths = names(judgedBaseTree, fromTree);
      const newPaths = names(newBaseTree, toTree);
      const headChangedPaths = names(fromTree, toTree);
      if (!judgedPaths || !newPaths || !headChangedPaths) refuse('a patch path list is unreadable');
      const isOwned = (p) => declared.some((d) => owns(d, p));
      const outside = newPaths.find((p) => !isOwned(p));
      if (outside) refuse(`candidate diff changes non-owned path ${outside} — another path differs from the new base`);
      const judgedOutside = judgedPaths.find((p) => !isOwned(p));
      if (judgedOutside) refuse(`judged diff changes non-owned path ${judgedOutside} — the ticket patch cannot be isolated`);
      const blob = (tree, name) => {
        const r = git(['ls-tree', '-z', tree, '--', `:(literal)${name}`]);
        if (r.status !== 0) return undefined;
        if (!r.out) return null;
        const entry = r.out.split('\0').find((line) => line.endsWith(`\t${name}`));
        return entry && /^\d+ blob [0-9a-f]{40}\t/.test(entry) ? entry.split('\t')[0].split(' ')[2] : undefined;
      };
      for (const name of new Set([...judgedPaths, ...newPaths, ...headChangedPaths.filter(isOwned)])) {
        const before = blob(fromTree, name);
        const after = blob(toTree, name);
        if (before === undefined || after === undefined || before !== after) {
          refuse(`owned blob differs or is unreadable at ${name}`);
        }
        if (blob(judgedBaseTree, name) !== blob(newBaseTree, name)) {
          refuse(`owned base blob changed at ${name}`);
        }
      }
      const patchId = (baseTree, headTree) => {
        const diff = git(['diff', '--no-ext-diff', '--no-renames', '--binary', '--full-index', baseTree, headTree]);
        if (diff.status !== 0) return null;
        const id = spawnSync('git', ['patch-id', '--stable'], { input: diff.out, encoding: 'utf8', cwd: worktree });
        const match = id.status === 0 && (id.stdout || '').match(/^([0-9a-f]{40})\s/);
        return match ? match[1] : null;
      };
      const judgedPatch = patchId(judgedBaseTree, fromTree);
      const newPatch = patchId(newBaseTree, toTree);
      if (!judgedPatch || !newPatch || judgedPatch !== newPatch) {
        refuse('patch-id is unreadable or differs — the ticket patch changed');
      }
      carryKind = 'patch-id';
    }

    const latestView = spawnSync('gh', ['pr', 'view', String(pr), ...repoArg, '--json', 'body,headRefOid,baseRefName,number'], { encoding: 'utf8', cwd: worktree });
    if (latestView.status !== 0) {
      refuse(`live PR identity could not be rechecked before carry: ${(latestView.stderr || '').trim() || `exit ${latestView.status}`}`);
    }
    let latest = {};
    try { latest = JSON.parse(latestView.stdout); } catch (e) {
      refuse(`live PR identity recheck returned unparseable JSON (${e.message})`);
    }
    if ((latest.number !== undefined && Number(latest.number) !== pr)
        || normSha(latest.headRefOid) !== from
        || String(latest.baseRefName || '') !== baseName
        || String(latest.body || '') !== String(live.body || '')) {
      refuse('the live PR changed while carry was being proved — fresh review is required');
    }

    // ── proved: re-bind head=, and claim nothing else ─────────────────────────
    // Re-binding `head=` is what keeps every existing reader untouched: there is
    // no new concept for `gateConform`, the board, the guard or state-sync to
    // learn. Two rules about the keys, both mechanical rather than stated:
    //
    //   `checks=` is DROPPED. A green is measured by CI against a base, and this
    //   proof says nothing about CI — the merge commit is a new merge base, which
    //   is why CI correctly re-runs on it. Carrying the key would be a claim
    //   about a build nobody ran.
    //
    //   `carried_from=` records the head a judge actually read, and the FIRST one
    //   survives a chain of carries. Without it a carried verdict is
    //   indistinguishable from one rendered against this head, and the audit
    //   trail cannot answer which head a human or an agent actually looked at.
    const parts = [];
    for (const [k, v] of Object.entries(gate)) {
      if (['head', 'checks', 'carried_from', 'carried', 'base_tree', 'base', 'from'].includes(k)) continue;
      parts.push(`${k}=${v}`);
    }
    const originalJudge = shortSha(gate.carried_from || gate.from || from);
    const meta = [`base_tree=${newBaseTree}`, `carried_from=${originalJudge}`];
    if (carryKind === 'patch-id') meta.push('carried=patch-id');
    let description = [...parts, ...meta].join(', ');
    if (description.length > STATUS_MAX) {
      const compact = [`base=${newBaseTree}`, `from=${originalJudge}`];
      if (carryKind === 'patch-id') compact.push('carried=patch-id');
      description = [...parts, ...compact].join(',');
    }
    refuse('new head requires a fresh authenticated architecture verdict; retained review remains history',
      { from, to, base_tree: newBaseTree });
  }
}
