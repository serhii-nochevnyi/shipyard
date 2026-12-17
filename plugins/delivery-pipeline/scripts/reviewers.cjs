#!/usr/bin/env node
'use strict';

const { isDevelopmentArtifact } = require('./development-artifacts.cjs');

// Reviewer plumbing for the babysit loop.
//
//   reviewers.cjs reinit     <pr> [--json] [--force]
//        re-initialize the bot reviewers after a push: CodeRabbit full re-review
//        + re-request Copilot. Idempotent by design (see below).
//   reviewers.cjs unresolved <pr>
//        print unresolved review threads as JSON (input for the review-fix agent),
//        plus `review_decision` and a `clean` verdict. A review VERDICT outlives
//        the threads it was filed with, so "0 unresolved" is not "settled" —
//        report both or the caller reads a clean board over a standing
//        CHANGES_REQUESTED.
//   reviewers.cjs feedback   <pr> [--no-since-head]
//        EVERYTHING a reviewer said SINCE THE LAST PUSH, in one call: unresolved
//        threads + the bots' PR-level comments (CodeRabbit's summary/nitpick
//        blocks, Copilot's remarks) + review verdicts + engagement. Threads alone
//        miss the PR-level half, which is where CodeRabbit files most of its
//        findings — a fixer working from `unresolved` only never saw them.
//        The window is the head commit's date, because a fixer on round 4 read
//        rounds 1–3's already-addressed comments as live work. `--no-since-head`
//        restores the whole history for a human who wants the record.
//   reviewers.cjs status     <pr> [--json]
//        which bot reviewers have ACTUALLY engaged on this PR, plus the review
//        verdicts BOTH ways — the raw history and the current one-per-reviewer
//        reduction — so the difference between "it said" and "it says" is visible
//
// Copilot does not re-review a push on its own — it must be re-requested.
// A missing/disabled reviewer is a warning, not a failure, but the warning now
// carries the real API error: the previous blanket "reviewer unavailable on this
// repo" masked payload bugs indistinguishably from a repo without Copilot.
//
// CodeRabbit re-review is requested by posting a comment, and the babysit loop
// calls reinit after EVERY push — which turned into an unbounded comment stream
// on repos where CodeRabbit is not installed at all. So reinit only asks again
// once the bot has actually responded to the previous ask (`--force` overrides).

const { execFileSync } = require('child_process');
const reviewSignatures = require('./review-signature.cjs');
const { loadConfig, repoValue } = require('./pipeline-config.cjs');

const argv = process.argv.slice(2);
const cmd = argv[0];
const pr = Number(argv[1]);
const asJson = argv.includes('--json');
const force = argv.includes('--force');

// A PR NUMBER means nothing without a repo, and this script resolves the repo
// from the current directory. In a multi-repo phase that is a live hazard: run it
// from the wrong checkout and `reinit` posts "@coderabbitai full review" on some
// unrelated PR that happens to share the number. `--repo owner/name` pins it.
const repoIdx = argv.indexOf('--repo');
const REPO = repoIdx === -1 ? null : String(argv[repoIdx + 1] || '');
if (repoIdx !== -1 && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(REPO)) {
  console.error(`reviewers: --repo "${REPO}" is not an owner/name slug`);
  process.exit(2);
}
const REPO_ARG = REPO ? ['--repo', REPO] : [];
// `{owner}/{repo}` is a placeholder `gh api` expands from the current repository
// — and NOTHING expands it anywhere else. It belongs in an api PATH and never in
// a `--repo` flag, where gh wants an OWNER/REPO slug and errors on anything else.
// Measured 2026-09-07: `unresolved 27` reported `clean: false` with zero
// unresolved threads (the decision query had errored and `null` is not clean)
// while the same call with an explicit `--repo` reported `clean: true` — a false
// "review not settled" that keeps a green PR out of `merge` indefinitely. Every
// `gh pr …` call takes REPO_ARG; only api paths take this.
const OWNER_REPO = REPO || '{owner}/{repo}';

// Default ON: the feedback a fixer acts on is the feedback filed against the
// code that is actually on the branch. `--no-since-head` is the escape hatch for
// a human reading the record rather than a round servicing it.
const sinceHead = !argv.includes('--no-since-head');

if (require.main === module && (!['reinit', 'request', 'comment', 'reply', 'unresolved', 'status', 'feedback', 'resolve'].includes(cmd) || !Number.isInteger(pr) || pr <= 0)) {
  console.error('usage: reviewers.cjs <reinit|unresolved|feedback|status> <pr> [--json] [--repo owner/name]\n' +
                '       reviewers.cjs request <pr> --reviewer <login>\n' +
                '       reviewers.cjs comment <pr> --body <text>\n' +
                '       reviewers.cjs reply <pr> --comment <id> --body <text>\n' +
                '       reviewers.cjs resolve <pr> <threadId> [<threadId> ...]\n' +
                '       Protected writes require --graph <path> and --duty <selector> or a bound publish reinit.');
  process.exit(2);
}

function gh(args, { tolerate = false } = {}) {
  try {
    const env = { ...process.env, GH_HOST: 'github.com' };
    delete env.GH_REPO;
    return execFileSync('gh', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const detail = e.stderr ? String(e.stderr).trim() : e.message;
    const msg = `gh ${args.join(' ')} failed: ${detail}`;
    if (tolerate) return { error: detail };
    console.error(`reviewers: ${msg}`);
    process.exit(1);
  }
}

function ghJson(args, fallback) {
  const out = gh(args, { tolerate: true });
  if (typeof out !== 'string') return fallback;
  try { return JSON.parse(out); } catch { return fallback; }
}

function ghJsonResult(args) {
  const out = gh(args, { tolerate: true });
  if (typeof out !== 'string') return { ok: false, value: null };
  try { return { ok: true, value: JSON.parse(out) }; } catch { return { ok: false, value: null }; }
}

const CODERABBIT = 'coderabbitai';
const COPILOT_BOT = 'copilot-pull-request-reviewer[bot]';
const REVIEW_MARKER = '@coderabbitai full review';

const isCodeRabbit = (login) => String(login || '').toLowerCase().startsWith(CODERABBIT);
const REVIEW_COMMAND_REPLY = /<!--\s*CodeRabbit review command invocation:\s*v\d+:[0-9a-f]+\s*-->/;
// @contract: CodeRabbit's reply to a review command reports that command; it is never review feedback.
const isReviewCommandReply = (login, body) => isCodeRabbit(login) && REVIEW_COMMAND_REPLY.test(String(body || ''));
const isCopilot = (login) => String(login || '').toLowerCase().startsWith('copilot');

// @contract: built-in bot identities remain active even with an explicit empty list.
function botIdentity(login, configured = []) {
  const name = String(login || '').toLowerCase();
  return configured.some((entry) => {
    const value = String(entry).toLowerCase();
    return value.endsWith('*') ? name.startsWith(value.slice(0, -1)) : name === value;
  });
}

function targetRepository(repo = REPO) {
  if (repo && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) return repo;
  const view = ghJson(['repo', 'view', '--json', 'owner,name'], null);
  return view && view.owner && view.owner.login && view.name
    ? `${view.owner.login}/${view.name}` : null;
}

// @contract: classify against the target repository, never the process checkout.
function effectiveBotPolicy(repo, configured = undefined, projectRoot = process.cwd()) {
  const value = configured === undefined && repo
    ? repoValue(loadConfig(projectRoot), 'reviewer_bots', repo) : configured;
  return ['coderabbitai*', 'copilot*', ...(Array.isArray(value) ? value : [])];
}

function isHumanHeadApproval(row, headSha, prAuthor, bots) {
  const login = String(row && row.user && row.user.login || '').toLowerCase();
  const author = String(prAuthor && prAuthor.login || prAuthor || '').toLowerCase();
  return Boolean(row && row.state === 'APPROVED' && headSha && row.commit_id === headSha
    && row.user && row.user.type === 'User' && login && login !== author
    && !login.endsWith('[bot]') && !botIdentity(login, bots));
}

// @contract: both readable rule surfaces must affirm no review requirement; unknown repo refuses.
function branchRequiresNoReview(base, repo = null) {
  if (!base || !repo || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) return false;
  const encoded = encodeURIComponent(base);
  const rules = ghJsonResult(['api', `repos/${repo}/rules/branches/${encoded}`]);
  if (!rules.ok || !Array.isArray(rules.value) || rules.value.length !== 0) return false;
  const branch = ghJsonResult(['api', `repos/${repo}/branches/${encoded}`]);
  return Boolean(branch.ok && branch.value && branch.value.protected === false);
}

// Timestamps, in one place: `prActivity` reduces rows to their newest date and
// the verdict reduction below reduces them to the newest ROW. Same comparison,
// two shapes, and it used to exist only inside the first.
const at = (v) => (v ? Date.parse(v) : 0);
const latest = (rows, pick) => rows.reduce((max, r) => Math.max(max, at(pick(r))), 0);

// A verdict is the reviewer's LAST word. `changes_requested` used to be
// `some(state === 'CHANGES_REQUESTED')` over EVERY historical review, so a
// reviewer who later approved still read as blocking and the PR could never be
// called settled. GitHub's own `reviewDecision` reduces to one state per author;
// the bot verdicts this script aggregates have to be reduced the same way or the
// two disagree about the same PR.
//
// Only DECIDING states take part. A COMMENTED review is not an opinion about
// whether the PR may land, and GitHub does not let one supersede a
// CHANGES_REQUESTED — a reduction that took the plain last row would call a PR
// settled because its reviewer left a remark afterwards.
const DECIDING = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
function currentVerdicts(rows) {
  const byAuthor = new Map();
  for (const r of rows) {
    if (!DECIDING.has(r.state)) continue;
    const author = r.author || 'unknown';
    const prev = byAuthor.get(author);
    if (!prev || at(r.submitted_at) >= at(prev.submitted_at)) byAuthor.set(author, r);
  }
  return [...byAuthor.values()].sort((a, b) => at(a.submitted_at) - at(b.submitted_at));
}
const verdictRow = (r) => ({
  author: (r.user && r.user.login) || 'unknown',
  bot: isCodeRabbit(r.user && r.user.login) || isCopilot(r.user && r.user.login),
  state: r.state,
  submitted_at: r.submitted_at,
  url: r.html_url,
});

function normalizedReviews(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.state && r.state !== 'PENDING')
    .map((r) => ({ ...r, author: ((r.user && r.user.login) || 'unknown') }));
}

function processOnly(view) {
  return Array.isArray(view?.files) && view.files.length > 0
    && view.files.every(file => isDevelopmentArtifact(file.path));
}

function reviewFreshness(view, reviews, readable = true, configured = undefined, repo = null) {
  if (processOnly(view)) {
    return { fresh: true, reason: 'development-artifacts-only', stale_authors: [], remedy: null,
      review_fresh: true, review_freshness_required: false, review_freshness_reason: null };
  }
  if (!view || view.reviewDecision !== 'APPROVED') {
    const standing = readable && view?.reviewDecision === 'CHANGES_REQUESTED'
      ? currentVerdicts(normalizedReviews(reviews)).filter((row) => row.state === 'CHANGES_REQUESTED') : [];
    const target = standing.length ? repo || (configured === undefined ? targetRepository() : null) : null;
    const bots = standing.length ? effectiveBotPolicy(target, configured) : null;
    return { bot_changes_only: standing.length > 0 && standing.every((row) => botIdentity(row.author, bots)), head_sha: view?.headRefOid || null, fresh: true, reason: null, stale_authors: [], remedy: null,
      review_fresh: true, review_freshness_required: false, review_freshness_reason: null };
  }
  const headSha = view.headRefOid || null;
  const headDates = (Array.isArray(view.commits) ? view.commits : [])
    .map((commit) => at(commit.committedDate || commit.authoredDate))
    .filter((value) => value > 0);
  const headAt = headDates.length ? Math.max(...headDates) : 0;
  const observed = normalizedReviews(reviews);
  const validReviews = readable && observed.every((row) => !DECIDING.has(row.state)
    || Number.isFinite(Date.parse(row.submitted_at || '')));
  const current = currentVerdicts(observed);
  const approvals = current.filter((row) => row.state === 'APPROVED');
  const stale = approvals.filter((row) => row.commit_id !== headSha);
  const onHead = approvals.filter((row) => row.commit_id === headSha);
  const target = repo || (configured === undefined ? targetRepository() : null);
  const bots = effectiveBotPolicy(target, configured);
  const staleBotOnly = validReviews && Boolean(headSha) && stale.length > 0
    && stale.every((row) => botIdentity(row.author, bots));
  const humanOnHead = onHead.some((row) => isHumanHeadApproval(row, headSha, view.author, bots));
  // @contract: a stale human remains a refusal even if another reviewer approved this head.
  const ignored = staleBotOnly && (humanOnHead || branchRequiresNoReview(view.baseRefName, target));
  const fresh = validReviews && Boolean(headSha) && (stale.length === 0 && onHead.length > 0 || ignored);
  const reason = ignored ? 'stale-bot-ignored' : fresh ? null : 'the APPROVED review is not bound to the current head commit';
  const remedy = fresh ? null : `reviewers.cjs reinit ${view.number || pr} --force`;
  return {
    fresh, reason, stale_authors: stale.map((row) => row.author), remedy,
    stale_bot_only: staleBotOnly,
    review_fresh: fresh,
    review_freshness_required: true,
    review_freshness_reason: reason,
    head_sha: headSha,
    head_committed_at: headAt ? new Date(headAt).toISOString() : null,
    approved_reviews: approvals.map((row) => ({
      author: row.author,
      state: row.state,
      commit_id: row.commit_id || null,
      submitted_at: row.submitted_at || null,
      user: row.user && typeof row.user === 'object' ? {
        login: row.user.login || null,
        type: row.user.type || null,
      } : null,
    })),
  };
}

// @contract: importing these probes must never run the reviewers CLI or contact GitHub.
if (require.main !== module) {
  module.exports = { reviewFreshness, branchRequiresNoReview, effectiveBotPolicy, isHumanHeadApproval, observeReviewRequest };
  return;
}

function prActivity(repo = OWNER_REPO) {
  const host = repo === '{owner}/{repo}' ? [] : ['--hostname', 'github.com'];
  const comments = ghJson(['api', `repos/${repo}/issues/${pr}/comments`, '--paginate', ...host], []);
  const reviews = ghJson(['api', `repos/${repo}/pulls/${pr}/reviews`, '--paginate', ...host], []);

  return {
    comments,
    reviews,
    lastRequest: latest(
      comments.filter((c) => String(c.body || '').includes(REVIEW_MARKER)),
      (c) => c.created_at
    ),
    lastCodeRabbit: Math.max(
      latest(comments.filter((c) => isCodeRabbit(c.user && c.user.login)), (c) => c.created_at),
      latest(reviews.filter((r) => isCodeRabbit(r.user && r.user.login)), (r) => r.submitted_at)
    ),
    lastCopilot: Math.max(
      latest(comments.filter((c) => isCopilot(c.user && c.user.login)), (c) => c.created_at),
      latest(reviews.filter((r) => isCopilot(r.user && r.user.login)), (r) => r.submitted_at)
    ),
  };
}

function report(result) {
  if (asJson) {
    const { lines, ...data } = result;
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  for (const line of result.lines) console.log(line);
}

if (cmd === 'status') {
  const a = prActivity();
  // BOTH views of the verdicts, because the difference is the thing a human
  // came here to see: "CodeRabbit requested changes" and "CodeRabbit currently
  // approves" are both true of the same PR, and only one of them decides
  // anything. The raw list is the evidence; the reduction is the answer.
  const raw = a.reviews.filter((r) => r.state && r.state !== 'PENDING').map(verdictRow);
  const current = currentVerdicts(raw);
  const say = (rows) => (rows.length ? rows.map((v) => `${v.author} ${v.state}`).join(', ') : 'none');
  const result = {
    pr,
    coderabbit: { engaged: a.lastCodeRabbit > 0, last_activity: a.lastCodeRabbit ? new Date(a.lastCodeRabbit).toISOString() : null },
    copilot: { engaged: a.lastCopilot > 0, last_activity: a.lastCopilot ? new Date(a.lastCopilot).toISOString() : null },
    last_review_request: a.lastRequest ? new Date(a.lastRequest).toISOString() : null,
    reviews_raw: raw,
    current_reviews: current,
    changes_requested: current.some((v) => v.state === 'CHANGES_REQUESTED'),
    lines: [
      `PR #${pr}: CodeRabbit ${a.lastCodeRabbit ? 'engaged' : 'NEVER responded'}, Copilot ${a.lastCopilot ? 'engaged' : 'NEVER responded'}`,
      `  reviews (every one, oldest first): ${say(raw)}`,
      `  reviews (current, one per reviewer): ${say(current)}`
        + ` → changes_requested: ${current.some((v) => v.state === 'CHANGES_REQUESTED')}`,
    ],
  };
  report(result);
  process.exit(0);
}

function legacyReinit(repo, repoArgs, write) {
  const changedFiles = ghJson(['pr', 'view', String(pr), ...repoArgs, '--json', 'files'], null);
  if (changedFiles && Array.isArray(changedFiles.files) && changedFiles.files.length
      && changedFiles.files.every(file => isDevelopmentArtifact(file.path))) {
    report({ pr, coderabbit: { requested: false }, copilot: { requested: false },
      lines: ['Development artifacts are excluded from review requests.'] });
    return;
  }
  const a = prActivity(repo);
  const lines = [];
  const result = { pr, coderabbit: {}, copilot: {}, lines };

  // Ask CodeRabbit again only when it responded to the previous ask (or we have
  // never asked). Otherwise the ask is still outstanding and repeating it just
  // adds noise — on a repo without CodeRabbit, forever.
  const shouldAsk = force || a.lastRequest === 0 || a.lastCodeRabbit > a.lastRequest;
  if (shouldAsk) {
    // tolerated: a repo that rejects PR comments must not abort the babysit round
    const posted = write(['pr', 'comment', String(pr), ...repoArgs, '--body', REVIEW_MARKER]);
    if (typeof posted === 'string') {
      result.coderabbit = { requested: true, reason: force ? 'forced' : a.lastRequest === 0 ? 'first request' : 'bot responded to the previous request' };
      lines.push(`PR #${pr}: requested CodeRabbit full review`);
    } else {
      result.coderabbit = { requested: false, error: posted.error };
      lines.push(`PR #${pr}: CodeRabbit request FAILED — ${posted.error}`);
    }
  } else {
    result.coderabbit = { requested: false, reason: 'a previous request is still unanswered — not repeating it (use --force to override)' };
    lines.push(`PR #${pr}: CodeRabbit request skipped — the previous one is still unanswered${a.lastCodeRabbit === 0 ? ' (CodeRabbit has never responded on this PR — is it installed?)' : ''}`);
  }

  const copilot = write(['api', '-X', 'POST', `repos/${repo}/pulls/${pr}/requested_reviewers`,
    '-f', `reviewers[]=${COPILOT_BOT}`, '--hostname', 'github.com']);
  if (typeof copilot === 'string') {
    result.copilot = { requested: true };
    lines.push(`PR #${pr}: re-requested Copilot review`);
  } else {
    result.copilot = { requested: false, error: copilot.error };
    lines.push(`PR #${pr}: Copilot re-request FAILED — ${copilot.error}`);
    lines.push('  (if this repo has no Copilot code review enabled that is expected; otherwise the payload/permissions need attention — it is NOT silently fine)');
  }

  report(result);
  return;
}

function mutationOptions() {
  const values = { threads: [] };
  const expected = new Set(['--repo', '--graph', '--ticket', '--duty', '--effect', '--reviewer', '--comment', '--body',
    '--json', '--force', '--observe']);
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (cmd === 'resolve' && !key.startsWith('--') && /^[A-Za-z0-9_+/=-]+$/.test(key)) {
      values.threads.push(key);
      continue;
    }
    if (!expected.delete(key)) throw new Error('an unsupported or repeated reviewer option was supplied');
    if (['--json', '--force', '--observe'].includes(key)) values[key.slice(2)] = true;
    else {
      const value = argv[++i];
      if (!value || key !== '--body' && value.startsWith('--')) throw new Error(`${key} requires a value`);
      values[key.slice(2)] = value;
    }
  }
  if (values.effect && values.duty || (values.effect || values.duty) && !values.graph
      || values.effect && !values.effect.startsWith('publish-')
        && !(cmd === 'reinit' && values.force && !values.observe && /^review-[a-f0-9]{64}$/.test(values.effect))
        && !/^legacy-publish-(?:review-)?[a-f0-9]{64}$/.test(values.effect)
      || values.duty && !/^duty-[a-f0-9-]{36}$/.test(values.duty)
      || values.observe && !values.effect) throw new Error('reviewer effect and duty selectors require their explicit bound graph');
  if (cmd === 'resolve' && (!values.threads.length || new Set(values.threads).size !== values.threads.length)
      || cmd === 'request' && !/^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(values.reviewer || '')
      || cmd === 'reply' && !/^[1-9]\d*$/.test(values.comment || '')
      || ['comment', 'reply'].includes(cmd) && (!values.body?.trim() || Buffer.byteLength(values.body) > 32768
        || values.body.includes('<!-- shipyard-review:'))) throw new Error('the reviewer action has invalid or incomplete inputs');
  return values;
}

function reviewPages(result) {
  if (!Array.isArray(result) || !result.length || result.some(page => !Array.isArray(page))) {
    throw new Error('complete reviewer feedback is unreadable');
  }
  return result.flat();
}

function targetedComment(comments, body, { marker }, parent = null, strict = false) {
  const matches = comments.filter(comment => typeof comment.body === 'string'
    && (strict ? comment.body.includes(marker) : comment.body.split('\n').includes(marker)));
  if (matches.length > 1 || matches.some(comment => !Number.isSafeInteger(comment.id) || comment.id < 1
      || comment.body !== `${body}\n\n${marker}` || parent !== null && comment.in_reply_to_id !== parent)) {
    throw new Error('reviewer comment identity, body or parent is unverified');
  }
  return matches.length ? { comment_id: matches[0].id } : null;
}

function requestedReviewer(requested, login, strict = false) {
  if (!Array.isArray(requested?.users) || requested.users.some(row => typeof row?.login !== 'string')) {
    throw new Error('the current requested reviewers are unreadable');
  }
  const matches = requested.users.filter(row => row.login.toLowerCase() === login.toLowerCase());
  if (strict && matches.length > 1) throw new Error('the current requested reviewer is ambiguous');
  return matches.length ? { requested: login } : null;
}

function exactHeadReviewIds(reviews, login, head, strict) {
  const { validOid } = require('./ticket-pr-match.cjs');
  return reviews.filter(row => row?.user?.login?.toLowerCase() === login.toLowerCase()).filter(row => {
    const validId = Number.isSafeInteger(row.id) && row.id > 0;
    if (strict && (!validId || !validOid(row.commit_id))) throw new Error('the reviewer history is unreadable');
    return validId && row.commit_id === head;
  }).map(row => row.id);
}

function newReviewReceipt(ids, before, strict = false) {
  const added = ids.filter(id => !before.includes(id));
  if (strict && added.length > 1) throw new Error('the exact-head review receipt is ambiguous');
  return added.length ? { review_id: added[0] } : null;
}

function reviewerActionDigest(cmd, { repo, number, head, base, baseOid }, { threads, reviewer, comment, body }, force) {
  const { digest } = require('./run-controller.cjs');
  return digest([cmd, repo.toLowerCase(), number, head, base, baseOid, threads, reviewer ?? null, comment ?? null,
    body ?? null, force]);
}

async function observeReviewRequest({ subject, review }, read) {
  const { checkPullRequest } = require('./deliver-dispatch.cjs');
  const { repo, number, head, base, baseOid } = subject;
  const pull = `repos/${repo}/pulls/${number}`;
  const issue = `repos/${repo}/issues/${number}`;
  const exact = async () => {
    const remote = await read(['api', pull]);
    if (remote?.number !== number || remote.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) {
      throw new Error('the reviewer observation returned another PR identity');
    }
    checkPullRequest(remote, subject);
  };
  const history = review === undefined ? {} : review?.steps;
  if (review !== undefined && (review?.digest !== reviewerActionDigest('reinit', subject, { threads: [] }, true)
    || !history || typeof history !== 'object' || Array.isArray(history)
    || Object.keys(history).some(key => !['coderabbit', 'request'].includes(key)))) {
    throw new Error('the retained reviewer action is unreadable or describes another revision');
  }
  await exact();
  const steps = {};
  const reviewers = [];
  const completed = [];
  for (const [key, step] of Object.entries(history)) {
    if (step?.done === true && step.result === false) {
      steps[key] = null;
      completed.push(key);
      continue;
    }
    const baseline = step?.before;
    if (!/^<!-- shipyard-review:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12} -->$/.test(step?.marker || '')
        || step.submitted && step.tracked !== true
        || (key === 'coderabbit' ? !Number.isFinite(baseline?.lastRequest) || !Number.isFinite(baseline?.lastBot)
          : !Array.isArray(baseline) || baseline.some(id => !Number.isSafeInteger(id) || id < 1))) {
      throw new Error('the retained reviewer marker, submission or baseline is unreadable');
    }
    let observation;
    if (key === 'coderabbit') {
      const comments = reviewPages(await read(['api', `${issue}/comments`, '--paginate', '--slurp']));
      if (comments.some(row => typeof row?.body !== 'string' || !Number.isSafeInteger(row.id) || row.id < 1)
          || new Set(comments.map(row => row.id)).size !== comments.length) {
        throw new Error('the reviewer comment inventory is unreadable or ambiguous');
      }
      observation = targetedComment(comments, REVIEW_MARKER, step, null, true);
    } else {
      observation = requestedReviewer(await read(['api', `${pull}/requested_reviewers`]), COPILOT_BOT, true);
      if (!observation) {
        const reviews = reviewPages(await read(['api', `${pull}/reviews`, '--paginate', '--slurp']));
        if (reviews.some(row => typeof row?.user?.login !== 'string')) {
          throw new Error('the reviewer history is unreadable');
        }
        observation = newReviewReceipt(exactHeadReviewIds(reviews, COPILOT_BOT, head, true), baseline, true);
      }
    }
    if (step.done && step.result && (!observation
        || key === 'coderabbit' && observation.comment_id !== step.observation?.comment_id)) {
      throw new Error('the retained reviewer result disagrees with the live readback');
    }
    steps[key] = observation;
    if (observation) {
      reviewers.push(key === 'coderabbit' ? CODERABBIT : 'copilot');
      completed.push(key);
    }
  }
  await exact();
  return { repo, pr: number, head, base, base_oid: baseOid, reviewers, steps, complete: completed.length === 2 };
}

function reviewerEffects(options) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { bindEpic, createRunController, runEffectCommand, effectProcessPresent, digest } = require('./run-controller.cjs');
  const { timeoutFromEnv } = require('./command-runner.cjs');
  const { bindingReference, loadTicket, phaseNumber, livePullRequest, checkPullRequest } = require('./deliver-dispatch.cjs');
  const crypto = require('node:crypto');
  const env = { ...process.env, GH_HOST: 'github.com' };
  const repo = targetRepository();
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('the reviewer pull request repository is unavailable');
  delete env.GH_REPO;
  const repoArgs = ['--repo', `github.com/${repo}`];
  const timeoutMs = timeoutFromEnv('SHIPYARD_GH_TIMEOUT_MS', 30_000, 5 * 60_000);
  const raw = (_file, args) => execFileSync('gh', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }).trim();
  const api = args => JSON.parse(raw('gh', args));
  const live = livePullRequest(raw, repo, pr);
  const subject = { repo, number: pr, branch: live.head.ref, head: live.head.sha, base: live.base.ref, baseOid: live.base.sha };
  checkPullRequest(live, subject);
  const controller = createRunController();
  const lookup = (remote, publication) => controller.lookupReviewerTarget({ ...subject, title: remote.title, body: remote.body }, publication);
  let publicationMarker;
  const reload = () => {
    const remote = checkPullRequest(livePullRequest(raw, repo, pr), subject);
    if (publicationMarker) {
      if ((remote.body || '').split('\n').filter(line => line === publicationMarker).length !== 1) {
        throw new Error('reviewer reinit no longer identifies the reserved publication');
      }
      if (lookup(remote, { owner, id }).status !== 'legacy') {
        throw new Error('the legacy reviewer target is protected or held by another intent');
      }
    }
    return remote;
  };
  let owner, kind, id = options.effect || options.duty, runner, graphDir, reference;
  const legacyPublication = options.effect?.startsWith('legacy-publish-');
  const legacyRecovery = legacyPublication && id.startsWith('legacy-publish-review-');
  const selected = legacyPublication ? null : lookup(live);
  let publicationTicket;
  if (legacyPublication) {
    if (cmd !== 'reinit' || force || !/^T-\d+-\d+$/.test(options.ticket || '')) {
      throw new Error('the legacy reviewer effect requires its exact publication grant');
    }
    kind = legacyRecovery ? 'legacy-publish-review' : 'legacy-publish';
    graphDir = fs.realpathSync(options.graph);
    const { row } = loadTicket(graphDir, options.ticket);
    owner = bindEpic({ graphDir, phase: phaseNumber(row.phase), membership: [options.ticket] });
    controller.withEffectRunner(owner, id, kind, null, claim => {
      const { details } = claim.operation;
      const progress = claim.progress;
      if (progress?.reinit !== 'running' || progress.pr !== pr || progress.head !== subject.head || progress.ledger !== true
          || details.ticket !== options.ticket || details.worktree !== fs.realpathSync(process.cwd())
          || details.repository !== `github:${repo.toLowerCase()}` || details.branch !== subject.branch
          || details.base !== subject.base || details.base_oid !== subject.baseOid || !details.marker
          || !claim.resources.some(item => item.repository === details.repository && item.kind === 'pr' && item.value === pr)) {
        throw new Error('the legacy publish reservation does not grant reviewer reinit on this head');
      }
      publicationMarker = details.marker;
    }, { child: true });
    reload();
    publicationTicket = options.ticket;
  } else if (selected.status !== 'legacy' || id) {
    if (selected.status !== 'protected') throw new Error('the reviewer effect has no unambiguous protected PR owner');
    reference = !id && cmd === 'reinit' && !env.SHIPYARD_EPIC_BINDING
      ? controller.sentinelReviewBinding(subject)
      : bindingReference({}, env);
    graphDir = options.graph ? fs.realpathSync(options.graph) : selected.protection.identity.graph_dir;
    if (graphDir !== selected.protection.identity.graph_dir) throw new Error('the reviewer graph differs from the protected PR owner');
    owner = controller.attachEpic(graphDir, reference, { publication: true });
    if (!id && cmd === 'reinit') id = 'review-' + digest([repo.toLowerCase(), pr, subject.head]);
    if (!id) throw new Error('a protected reviewer mutation requires its current member duty');
    const reservation = controller.reviewerReservation(owner, { ...subject, id, action: cmd });
    kind = reservation.kind;
    if (!options.effect && !options.duty && kind !== 'review-rerequest') {
      throw new Error('an unbound reviewer command cannot use another protected effect');
    }
    if (options.ticket && reservation.claim.operation.details.ticket !== options.ticket) {
      const state = require('./run-store.cjs').createGraphRunStore(graphDir).read();
      const epic = state.epics[require('./run-store.cjs').epicKey(reference)];
      if (epic?.checkpoint.recovery.admission?.attempts[id]?.ticket !== options.ticket) {
        throw new Error('the requested ticket differs from the reviewer duty');
      }
    }
    if (kind === 'ticket-publish') publicationTicket = reservation.claim.operation.details.ticket;
    env.SHIPYARD_EPIC_BINDING = JSON.stringify(reference);
  }
  if (publicationTicket) {
    const ledger = require('./pr-ledger.cjs').readLedger(graphDir).entries[publicationTicket];
    if (ledger?.number !== pr || ledger.head !== subject.branch || ledger.repo?.toLowerCase() !== repo.toLowerCase()) {
      throw new Error('reviewer reinit has no exact committed publication ledger');
    }
  }
  const actionDigest = reviewerActionDigest(cmd, subject, options, force);
  const legacy = { digest: actionDigest, steps: {} };
  const child = kind === 'ticket-publish' || legacyPublication;
  const sentinel = kind === 'review-rerequest';
  const singleAction = child || sentinel;
  const review = (callback, mutate = false) => {
    if (!owner) {
      if (mutate && lookup(reload()).status !== 'legacy') {
        throw new Error('the reviewer pull request now requires its current epic owner');
      }
      return callback(legacy, { mode: 'active' });
    }
    const change = (claim, context) => {
      if (sentinel && claim.review_helper_group !== process.ppid) throw new Error('the Sentinel review submitter changed');
      const writable = context.mode === 'active' && !options.observe
        && (claim.epoch === context.epoch || child && claim.epoch < context.epoch);
      if (mutate && !writable) {
        throw new Error('the current reviewer authority can only reconcile observations');
      }
      const previous = claim.progress?.review;
      let entry = singleAction || previous?.digest === actionDigest ? previous : claim.progress?.review_actions?.[actionDigest];
      if (claim.status !== 'linked' && !entry?.complete) throw new Error('the reviewer effect is no longer linked');
      if (!entry) {
        entry = { digest: actionDigest, steps: {} };
        if (writable || legacyPublication) {
          claim.progress ??= {};
          if (singleAction) claim.progress.review = entry;
          else (claim.progress.review_actions ??= {})[actionDigest] = entry;
        }
      }
      if (entry.digest !== actionDigest) throw new Error('the reviewer selector was already bound to another action or input');
      return callback(entry, { writable });
    };
    if (!child && !runner) {
      return controller.stagedEffect(owner, id, kind, (claim, context) => {
        if (claim.status !== 'settled') throw new Error('a reviewer action needs a live effect runner');
        return change(claim, context);
      });
    }
    return controller.withEffectRunner(owner, id, kind, runner, change, { mutate, child });
  };
  const submit = args => {
    if (!owner || child) {
      review(() => {}, true);
      return raw('gh', args);
    }
    return runEffectCommand('gh', args, { cwd: process.cwd(), env, deadline: Date.now() + timeoutMs,
      grant: { graphDir, reference, id, action: kind, runner },
      authorize(group) {
        reload();
        controller.withEffectRunner(owner, id, kind, runner, claim => {
          if (claim.runner.group && effectProcessPresent(-claim.runner.group)) throw new Error('the prior reviewer command is still active');
          claim.runner.group = group;
        }, { mutate: true });
      },
    });
  };
  const pages = endpoint => reviewPages(api(['api', endpoint, '--paginate', '--slurp']));
  const issueComments = () => {
    const comments = pages(`repos/${repo}/issues/${pr}/comments`);
    if (legacyPublication && comments.some(row => typeof row?.body !== 'string' || !Number.isSafeInteger(row.id) || row.id < 1)) {
      throw new Error('complete publication reviewer comments are unreadable');
    }
    return comments;
  };
  const prComments = () => pages(`repos/${repo}/pulls/${pr}/comments`);
  const prReviews = () => pages(`repos/${repo}/pulls/${pr}/reviews`);
  const permitted = () => !options.observe && review((_entry, context) => !owner || context.writable);
  async function stage(key, { baseline = () => null, observe, observeExisting = () => null, submitArgs,
    skip = () => false, optional = false, observeNonAcceptance }) {
    const existing = review(entry => structuredClone(entry.steps[key]));
    if (existing?.done) return existing.result;
    let pending = existing;
    if (!pending) {
      const initial = baseline();
      const observed = observeExisting(initial);
      if (observed) {
        reload();
        review(entry => { entry.steps[key] = { done: true, result: true, observation: observed }; });
        return true;
      }
      if (skip(initial)) {
        review(entry => { entry.steps[key] = { done: true, result: false }; });
        return false;
      }
      if (!permitted()) return null;
      pending = { before: initial, marker: `<!-- shipyard-review:${crypto.randomUUID()} -->` };
      review(entry => { entry.steps[key] = pending; }, true);
    }
    let observation = observe(pending);
    if (!observation) {
      if (!permitted()) return null;
      reload();
      observation = observe(pending);
      if (!observation) {
        if (pending.submitted && !pending.tracked) throw new Error('the prior reviewer command lacks a quiescence record');
        if (owner) {
          pending = { ...pending, submitted: true, tracked: true };
          review(entry => { entry.steps[key] = pending; }, true);
        }
        let response;
        try {
          response = await submit(submitArgs(pending));
        } catch (error) {
          const message = error.stderr?.toString().trim() || error.message;
          const refusal = legacyPublication ? /\(HTTP 422\)/ : /\(HTTP (?:403|404|422)\)/;
          if (!optional || error.code === 'ETIMEDOUT' || error.signal || error.quiescent === false
              || !refusal.test(message)) throw error;
          observation = observe(pending);
          if (!observation) {
            review(entry => { entry.steps[key] = { ...pending, done: true, result: false, error: message.slice(0, 512) }; });
            return false;
          }
        }
        if (!observation) observation = observe(pending);
        if (!observation && typeof response === 'string' && observeNonAcceptance) {
          const evidence = observeNonAcceptance(response, pending);
          if (evidence) {
            review(entry => { entry.steps[key] = { ...pending, done: true, result: false, observation: evidence }; });
            return false;
          }
        }
      }
      if (!observation) throw new Error('the reviewer mutation has no verified live result');
    }
    reload();
    review(entry => { entry.steps[key] = { ...pending, done: true, result: true, observation }; });
    return true;
  }
  async function requestReviewer(login, optional = false) {
    const reviewed = () => exactHeadReviewIds(prReviews(), login, subject.head, legacyPublication);
    const requested = () => api(['api', `repos/${repo}/pulls/${pr}/requested_reviewers`]);
    const requestedReview = () => requestedReviewer(requested(), login);
    const optionalPublication = legacyPublication && optional && login === COPILOT_BOT;
    return stage('request', {
      optional,
      ...(optionalPublication && { observeNonAcceptance(response, { before }) {
        const post = JSON.parse(response);
        const excludesCopilot = rows => Array.isArray(rows)
          && rows.every(row => typeof row?.login === 'string' && /^[a-z0-9_.-]+(?:\[bot\])?$/i.test(row.login)
            && !isCopilot(row.login));
        if (post?.number !== pr || post.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase()
            || !excludesCopilot(post.requested_reviewers)) return null;
        checkPullRequest(post, subject);
        reload();
        if (!excludesCopilot(requested()?.users)) return null;
        const reviews = prReviews();
        if (reviews.some(row => typeof row?.user?.login !== 'string' || !row.user.login.trim())
            || newReviewReceipt(exactHeadReviewIds(reviews, login, subject.head, true), before, true)) return null;
        reload();
        return { source: 'exact-post-and-readback', repo, pr, head: subject.head, base_oid: subject.baseOid };
      } }),
      baseline: reviewed,
      observeExisting: before => legacyPublication
        ? requestedReview() || (legacyRecovery && before.length ? { review_id: before[0] } : null) : null,
      observe: ({ before }) => requestedReview() || newReviewReceipt(reviewed(), before),
      submitArgs: () => ['api', '--method', 'POST', `repos/${repo}/pulls/${pr}/requested_reviewers`, '-f', `reviewers[]=${login}`],
    });
  }
  function loadThread(id) {
    const query = 'query($id:ID!){node(id:$id){... on PullRequestReviewThread{id isResolved pullRequest{number headRefOid repository{nameWithOwner}}}}}';
    const result = api(['api', 'graphql', '-f', `query=${query}`, '-f', `id=${id}`]);
    const thread = result?.data?.node;
    const remote = thread?.pullRequest;
    if (result?.errors || thread?.id !== id || typeof thread.isResolved !== 'boolean'
        || remote?.number !== pr || remote.headRefOid !== subject.head || remote.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) {
      throw new Error('the review thread is not on the verified pull request and head');
    }
    return thread.isResolved;
  }
  async function execute() {
    review(() => {});
    if (cmd === 'reinit') {
      const files = pages(`repos/${repo}/pulls/${pr}/files`);
      if (files.length && files.every(file => typeof file.filename === 'string' && isDevelopmentArtifact(file.filename))) {
        return { pr, coderabbit: { requested: false }, copilot: { requested: false }, lines: ['Development artifacts are excluded from review requests.'] };
      }
      const codeRabbit = await stage('coderabbit', {
        optional: !legacyPublication,
        baseline: () => {
          const comments = issueComments();
          const requests = comments.filter(comment => comment.body?.includes(REVIEW_MARKER));
          return {
            lastRequest: latest(requests, row => row.created_at),
            lastBot: Math.max(latest(comments.filter(row => isCodeRabbit(row.user?.login)), row => row.created_at),
              latest(prReviews().filter(row => isCodeRabbit(row.user?.login)), row => row.submitted_at)),
            ...(legacyPublication && { existing: requests.filter(row => {
              const [request, blank, marker, ...extra] = row.body.split('\n');
              return request === REVIEW_MARKER && (blank === undefined || blank === '' && !extra.length
                && /^<!-- shipyard-review:[a-f0-9-]{36} -->$/.test(marker));
            }) }),
          };
        },
        observeExisting: ({ lastBot, existing }) => {
          const comment = existing?.find(row => legacyRecovery || Date.parse(row.created_at) >= lastBot);
          return comment ? { comment_id: comment.id } : null;
        },
        skip: ({ lastRequest, lastBot }) => !legacyPublication && !force && lastRequest > 0 && lastBot <= lastRequest,
        observe: record => targetedComment(issueComments(), REVIEW_MARKER, record),
        submitArgs: ({ marker }) => ['pr', 'comment', String(pr), ...repoArgs, '--body', `${REVIEW_MARKER}\n\n${marker}`],
      });
      const copilot = await requestReviewer(COPILOT_BOT, true);
      const errors = review(entry => ({ coderabbit: entry.steps.coderabbit?.error, copilot: entry.steps.request?.error }));
      const summary = (name, success, error) => `PR #${pr}: ${name} request ${error || (success ? 'verified' : 'skipped or pending')}`;
      return { pr, coderabbit: { requested: codeRabbit === true, ...(errors.coderabbit ? { error: errors.coderabbit } : {}) },
        copilot: { requested: copilot === true, ...(errors.copilot ? { error: errors.copilot } : {}) },
        pending: codeRabbit === null || copilot === null,
        lines: [summary('CodeRabbit', codeRabbit, errors.coderabbit), summary('Copilot', copilot, errors.copilot)] };
    }
    if (cmd === 'request') return { pr, pending: await requestReviewer(options.reviewer) === null };
    if (cmd === 'resolve') {
      for (const id of options.threads) loadThread(id);
      let resolved = 0;
      for (const id of options.threads) {
        const result = await stage(id, {
          observe: () => loadThread(id) ? { thread_id: id } : null,
          submitArgs: () => ['api', 'graphql', '-f',
            'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}', '-f', `id=${id}`],
        });
        if (result) resolved++;
      }
      return { pr, resolved, failed: [], pending: resolved !== options.threads.length };
    }
    const parent = cmd === 'reply' ? Number(options.comment) : null;
    if (parent !== null && !prComments().some(row => row.id === parent && !row.in_reply_to_id)) {
      throw new Error('the reply parent is not a root comment on the verified PR');
    }
    const sent = await stage(cmd, {
      observe: record => targetedComment(parent === null ? issueComments() : prComments(), options.body, record, parent),
      submitArgs: ({ marker }) => parent === null
        ? ['pr', 'comment', String(pr), ...repoArgs, '--body', `${options.body}\n\n${marker}`]
        : ['api', '--method', 'POST', `repos/${repo}/pulls/${pr}/comments/${parent}/replies`, '-f', `body=${options.body}\n\n${marker}`],
    });
    return { pr, pending: sent === null };
  }
  return async () => {
    if (owner && !child) ({ runner } = controller.acquireEffectRunner(owner, id, kind));
    try {
      if (!owner && cmd === 'reinit') {
        legacyReinit(repo, repoArgs, args => {
          reload();
          review(() => {}, true);
          return gh(args, { tolerate: true });
        });
        return null;
      }
      const retained = review(entry => entry.complete ? structuredClone(entry.result) : null);
      if (retained) return retained;
      const result = await execute();
      if (!result.pending) {
        reload();
        review(entry => {
          entry.complete = true;
          entry.result = result;
        });
      }
      return result;
    } finally { if (runner) controller.releaseEffectRunner(owner, id, kind, runner); }
  };
}

if (['reinit', 'request', 'comment', 'reply', 'resolve'].includes(cmd)) {
  Promise.resolve().then(() => reviewerEffects(mutationOptions())()).then(result => {
    if (!result) return;
    if (cmd === 'reinit') report(result);
    else console.log(JSON.stringify(result, null, 2));
  }).catch(error => {
    const detail = error.code === 'ETIMEDOUT' ? error.message : error.stderr?.toString().trim() || error.message;
    console.error(`reviewers: ${detail}`);
    process.exitCode = 1;
  });
  return;
}

// cmd === 'unresolved' | 'feedback'
const repo = REPO
  ? { owner: { login: REPO.split('/')[0] }, name: REPO.split('/')[1] }
  : JSON.parse(gh(['repo', 'view', '--json', 'owner,name']));
const query = `
query($owner: String!, $name: String!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 100) {
            totalCount
            pageInfo { hasNextPage }
            nodes { author { login } body url }
          }
        }
      }
    }
  }
}`;

const threads = [];
let cursor = null;
for (;;) {
  const args = ['api', 'graphql',
    '-f', `query=${query}`,
    '-f', `owner=${repo.owner.login}`,
    '-f', `name=${repo.name}`,
    '-F', `pr=${pr}`];
  if (cursor) args.push('-f', `cursor=${cursor}`);
  const page = JSON.parse(gh(args)).data.repository.pullRequest.reviewThreads;
  threads.push(...page.nodes);
  if (!page.pageInfo.hasNextPage) break;
  cursor = page.pageInfo.endCursor;
}

const unresolved = threads
  .filter((t) => !t.isResolved && !isDevelopmentArtifact(t.path))
  .map((t) => ({
    // The GraphQL node id, and the ONLY way to resolve the thread
    // (`resolveReviewThread(input:{threadId:…})`). It was missing from both the
    // query and this projection, so every consumer was told to resolve threads
    // it had no handle for — which is why they were answered and left open, and
    // why the merge gate then refused on its own reviewers' work.
    id: t.id,
    path: t.path,
    line: t.line,
    outdated: t.isOutdated,
    author: t.comments.nodes[0]?.author?.login ?? 'unknown',
    url: t.comments.nodes[0]?.url ?? null,
    comments: t.comments.nodes.map((c) => c.body),
    // a silently truncated thread would hide the reviewer's actual point
    comment_count: t.comments.totalCount,
    comments_truncated: t.comments.pageInfo.hasNextPage === true,
  }))
  .map(reviewSignatures.decorate);

const truncatedThreads = unresolved.filter((t) => t.comments_truncated).map((t) => t.url);
const reviewSnapshot = reviewSignatures.snapshot(unresolved);
const threadReport = {
  pr,
  unresolved_count: unresolved.length,
  truncated_threads: truncatedThreads,
  threads: unresolved,
  review_findings: reviewSnapshot.findings,
  review_signatures: reviewSnapshot.signatures,
  review_coverage: reviewSnapshot.coverage,
  review_snapshot: reviewSnapshot,
  review_progress: reviewSignatures.progress([], reviewSnapshot),
};

if (cmd === 'unresolved') {
  // The review DECISION, not just the threads. A verdict lives on the review and
  // survives every thread being resolved, so "0 unresolved" and
  // CHANGES_REQUESTED coexist happily — measured on PR #645, which the board
  // reported as `17/17, 0 threads` and planned to merge while CodeRabbit's
  // CHANGES_REQUESTED still stood, unmoved by two later commits. `front.cjs` and
  // `sentinel.cjs` both read this field and both refuse the merge; the command
  // the loop actually reads before deciding a PR is clean did not report it, so
  // the only thing that ever saw the verdict was the thing already refusing.
  // REPO_ARG, not OWNER_REPO: `gh` does not expand `{owner}/{repo}` in a `--repo`
  // flag, so passing the placeholder errored the query and the `null` fallback
  // made `clean` false over zero unresolved threads. With no --repo given, gh
  // resolves the repository from the current directory — which is what this
  // command always meant.
  //
  // Three more fields ride on the same call, and that is the point of putting
  // them here: `sentinel.cjs duty` has to know whether the base moved under the
  // branch, it already spawns this command once per open PR per babysit round,
  // and `mergeStateStatus` costs nothing extra on a single-PR view. A second
  // query per PR per tick would be paid on every tick of the conveyor.
  const view = ghJson(['pr', 'view', String(pr), ...REPO_ARG, '--json',
    'reviewDecision,mergeStateStatus,baseRefName,headRefName,headRefOid,commits,files'], null);
  const reviewResult = ghJsonResult(['api', `repos/${OWNER_REPO}/pulls/${pr}/reviews`, '--paginate']);
  const freshness = reviewFreshness(view, reviewResult.value, reviewResult.ok);
  console.log(JSON.stringify({
    ...threadReport,
    // GitHub's own verdict on whether this branch can land as it stands: CLEAN,
    // DIRTY (conflicts) or BEHIND (the base moved, reported only where branch
    // protection requires up-to-date branches). `null` when the query failed —
    // never a benign default, because the caller's rule is "an unknown is not a
    // green" and it cannot apply that to a value we invented.
    merge_state: (view && view.mergeStateStatus) || null,
    base: (view && view.baseRefName) || null,
    head: (view && view.headRefName) || null,
    // null is honest for "the query failed" AND for "nobody has reviewed yet";
    // neither is a clean bill of health, and `clean` below says which is which.
    review_decision: (view && view.reviewDecision) || null,
    ...freshness,
    // The one-line answer to "may this PR be treated as settled". Threads alone
    // never were — and neither is a query that did not come back: `view === null`
    // means we do not KNOW the decision, which is not the same as knowing it is
    // benign. Unknown reads as not-clean, or this field would say `true` loudest
    // exactly when it has the least evidence.
    clean: unresolved.length === 0 && view !== null && (processOnly(view) || view.reviewDecision !== 'CHANGES_REQUESTED'),
  }, null, 2));
  process.exit(0);
}

// cmd === 'feedback' — the whole reviewer surface for one PR.
// Bots do not put everything in resolvable threads: CodeRabbit posts its summary
// and most nitpicks as PR-level issue comments, and a Copilot verdict lives on
// the review, not on a thread. A fixer that only read `unresolved` silently
// skipped them, which is how "green with 0 unresolved" coexisted with a page of
// unaddressed review findings.
const MAX_BODY = 6000;
const MAX_ITEMS = 30;
const clip = (body) => {
  const s = String(body || '');
  return s.length > MAX_BODY
    ? { body: s.slice(0, MAX_BODY), body_truncated: true, body_length: s.length }
    : { body: s, body_truncated: false, body_length: s.length };
};

const issueComments = ghJson(['api', `repos/${OWNER_REPO}/issues/${pr}/comments`, '--paginate'], []);
const reviews = ghJson(['api', `repos/${OWNER_REPO}/pulls/${pr}/reviews`, '--paginate'], []);
const isBot = (login) => isCodeRabbit(login) || isCopilot(login);

// WHEN the code under review last changed. Everything a reviewer said before
// that was said about a different diff: a fixer on round 4 was handed rounds
// 1–3's comments, every one of them already addressed, and re-litigated them.
// One `gh pr view` for the PR's commits; the newest committedDate is the push.
// `headRefOid` + one commit lookup is the fallback for a view that answered
// without the commit list.
//
// Unreadable → NO filtering, deliberately. Showing an addressed comment costs a
// paragraph; hiding a live one costs an unaddressed finding, and this window is
// not worth that trade.
function headCommitAt() {
  if (!sinceHead) return null;
  const view = ghJson(['pr', 'view', String(pr), ...REPO_ARG, '--json', 'commits,headRefOid'], null);
  if (!view) return null;
  const dates = (Array.isArray(view.commits) ? view.commits : [])
    .map((c) => at(c.committedDate || c.authoredDate))
    .filter((n) => n > 0);
  if (dates.length) return Math.max(...dates);
  if (!view.headRefOid) return null;
  const raw = gh(['api', `repos/${OWNER_REPO}/commits/${view.headRefOid}`,
    '--jq', '.commit.committer.date'], { tolerate: true });
  const t = typeof raw === 'string' ? at(raw.trim()) : 0;
  return t > 0 ? t : null;
}
const headAt = headCommitAt();

const allBotComments = issueComments
  .filter((c) => isBot(c.user && c.user.login))
  // our own re-review asks are echoed back by nobody, but keep the filter honest
  .filter((c) => !String(c.body || '').includes(REVIEW_MARKER))
  .filter((c) => !isReviewCommandReply(c.user && c.user.login, c.body));
const liveBotComments = headAt === null
  ? allBotComments
  : allBotComments.filter((c) => at(c.created_at) >= headAt);

const botComments = liveBotComments
  .slice(-MAX_ITEMS)
  .map((c) => ({ author: c.user.login, created_at: c.created_at, url: c.html_url, ...clip(c.body) }));

const verdicts = reviews
  .filter((r) => r.state && r.state !== 'PENDING')
  .slice(-MAX_ITEMS)
  .map((r) => ({ ...verdictRow(r), ...clip(r.body) }));
// One state per reviewer, newest wins. See currentVerdicts: the raw list is the
// evidence and this is the answer, and `some()` over the raw one called a PR
// blocked because a reviewer had once said so.
const current = currentVerdicts(verdicts);

const activity = prActivity();
console.log(JSON.stringify({
  ...threadReport,
  // The window itself, so a reader is never guessing whether they are looking at
  // the whole record or the live slice of it.
  since_head: headAt === null ? null : new Date(headAt).toISOString(),
  bot_comments: botComments,
  bot_comment_count: botComments.length,
  // Dropping evidence silently is its own defect: say how much was left out.
  bot_comments_before_head: allBotComments.length - liveBotComments.length,
  reviews: verdicts,
  current_reviews: current,
  changes_requested: current.some((v) => v.state === 'CHANGES_REQUESTED'),
  engagement: {
    coderabbit: { engaged: activity.lastCodeRabbit > 0, last_activity: activity.lastCodeRabbit ? new Date(activity.lastCodeRabbit).toISOString() : null },
    copilot: { engaged: activity.lastCopilot > 0, last_activity: activity.lastCopilot ? new Date(activity.lastCopilot).toISOString() : null },
    last_review_request: activity.lastRequest ? new Date(activity.lastRequest).toISOString() : null,
    // "no unresolved threads" on a PR a bot never looked at is not a clean bill
    // of health, and the sentinel has to be able to say which one it is.
    awaiting_response: activity.lastRequest > Math.max(activity.lastCodeRabbit, activity.lastCopilot),
  },
}, null, 2));
