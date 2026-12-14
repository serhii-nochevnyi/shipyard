'use strict';

// Shared ticket↔PR matching. Reporting retains advisory markers, while
// publication and handoff use matchPositiveTicketPr.
//
// Primary key: exact head-branch match against tickets.json's canonical branch.
// Fallback: ticket-ID marker in the PR title ("T-02-06: …", "… (T-02-06)") or a
// `ticket/<ID>-` branch prefix — needed because a re-decompose can rename the
// canonical branch slug and orphan an already-merged PR (observed in the wild:
// merged work re-surfacing on the board as `ready`).
//
// Several workspaces can deliver into the SAME repo with colliding ticket IDs
// (two different "T-01-01"s), so an ID hit alone is not enough: fallback
// candidates must also clear a title-similarity threshold vs the ticket title.

// OPEN outranks MERGED on purpose. A branch can carry a merged PR AND a newer
// open one (a follow-up on the same ticket); preferring the merged row made the
// ticket read as `merged`, which is what the reaper acts on — it removed the
// worktree and force-deleted a branch that still had an open PR and unmerged
// commits. The live PR is always the truer state.
const PR_STATE_RANK = { OPEN: 0, MERGED: 1, CLOSED: 2 };
const SIMILARITY_MIN = 0.5;
const POSITIVE_BASES = new Set(['head', 'recorded', 'previous-open', 'previous-merged']);
const validOid = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
const validNumber = (value) => Number.isSafeInteger(value) && value > 0;
const sameRepo = (a, b) => typeof a === 'string' && typeof b === 'string'
  ? a.toLowerCase() === b.toLowerCase() : (a ?? null) === (b ?? null);

// newest first, for rows that tie on state
function byRecency(a, b) {
  return Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0) || (b.number || 0) - (a.number || 0);
}

function tokens(s) {
  return new Set(
    String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)
  );
}

// share of the ticket-title tokens that also appear in the PR title
function titleSimilarity(ticketTitle, prTitle) {
  const want = tokens(ticketTitle);
  if (!want.size) return 0;
  const got = tokens(prTitle);
  let hit = 0;
  for (const w of want) if (got.has(w)) hit++;
  return hit / want.size;
}

function hasIdMarker(id, pr) {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^\\w-])${esc}([^\\w-]|$)`);
  return re.test(pr.title || '') || String(pr.headRefName || '').startsWith(`ticket/${id}-`);
}

// prs: rows from `gh pr list --json number,state,title,headRefName,...`
// → { pr, matchedBy: 'branch' | 'marker' } | null
function matchTicketPr(id, ticket, prs, recorded) {
  if (recorded && Number.isInteger(recorded.number)) {
    const pr = prs.find((p) => p.number === recorded.number);
    if (pr) {
      return pr.headRefName === recorded.head || pr.headRefName === ticket.branch
        ? { pr, matchedBy: 'recorded' }
        : null;
    }
  }

  const exact = prs
    .filter((p) => p.headRefName === ticket.branch)
    .sort((a, b) => (PR_STATE_RANK[a.state] ?? 9) - (PR_STATE_RANK[b.state] ?? 9) || byRecency(a, b));
  if (exact.length) return { pr: exact[0], matchedBy: 'head' };

  const candidates = prs
    .filter((p) => String(p.headRefName || '').startsWith('ticket/') && hasIdMarker(id, p))
    .map((p) => ({ p, sim: titleSimilarity(ticket.title, p.title) }))
    .filter((c) => c.sim >= SIMILARITY_MIN)
    .sort(
      (a, b) =>
        (PR_STATE_RANK[a.p.state] ?? 9) - (PR_STATE_RANK[b.p.state] ?? 9) ||
        b.sim - a.sim ||
        byRecency(a.p, b.p)
    );
  return candidates.length ? { pr: candidates[0].p, matchedBy: 'legacy-marker' } : null;
}

function repoScopedPr(pr, repository) {
  return pr && validNumber(pr.number) && Object.hasOwn(PR_STATE_RANK, pr.state)
    && typeof pr.headRefName === 'string' && pr.headRefName.length > 0
    && pr.isCrossRepository !== true && (pr.repo === undefined || sameRepo(pr.repo, repository));
}

function isMarkerMatch(row) {
  return row?.matched_by === 'marker' || row?.matched_by === 'legacy-marker';
}

function unverifiedPrNumber(row) {
  const legacyRecovery = row?.matched_by === 'previous-merged' && !row.pr_binding
    && row.pr_branch && row.pr_branch !== row.branch;
  if ((isMarkerMatch(row) || legacyRecovery) && validNumber(row.pr)) return row.pr;
  return validNumber(row?.unverified_pr) ? row.unverified_pr : null;
}

function verifiesPrBinding(row, ticket, repository) {
  const binding = row?.pr_binding;
  return !!(binding && POSITIVE_BASES.has(row.matched_by) && validNumber(row.pr)
    && unverifiedPrNumber(row) !== row.pr
    && typeof repository === 'string' && repository.length > 0
    && sameRepo(binding.repo, repository) && binding.ticket === ticket && binding.number === row.pr
    && typeof binding.branch === 'string' && binding.branch.length > 0
    && binding.branch === (row.pr_branch ?? row.branch)
    && (row.matched_by !== 'head' || binding.branch === row.branch));
}

function hasPriorPrIdentity(before, id, repo, repository = repo) {
  if (!before || !validNumber(before.pr) || !sameRepo(before.repo, repo)
      || unverifiedPrNumber(before) === before.pr) return false;
  if (before.pr_binding) return verifiesPrBinding(before, id, repository);
  // Old rows with no observed-head override were originally bound by their
  // exact canonical branch. Legacy rename rows did not record their provenance.
  return before.matched_by === undefined && typeof before.branch === 'string' && before.branch.length > 0
    && (before.pr_branch === undefined || before.pr_branch === before.branch);
}

function verifiesPriorLandedPr(before, candidate) {
  return !!(candidate && before?.status === 'merged' && validOid(before.merge_sha)
    && candidate.number === before.pr && candidate.state === 'MERGED'
    && candidate.headRefName === (before.pr_branch || before.branch)
    && candidate.baseRefName === before.merged_into && candidate.mergeCommit?.oid === before.merge_sha);
}

function consistentObservations(rows, head, repository) {
  const first = rows[0];
  if (!first || !rows.every((pr) => repoScopedPr(pr, repository) && pr.headRefName === head
      && pr.state === first.state && pr.baseRefName === first.baseRefName)) return false;
  const heads = new Set(rows.map((pr) => pr.headRefOid).filter(Boolean));
  const merges = new Set(rows.map((pr) => pr.mergeCommit?.oid).filter(Boolean));
  return heads.size <= 1 && merges.size <= 1;
}

// The caller scopes each query to the target repository. A number lookup
// supplies facts about a known binding and cannot establish a canonical-head
// observation by itself.
function matchPositiveTicketPr({
  id, ticket, repo = null, repository = repo, prs = [], headPrs = [], numberPrs = [], recorded = null, previous = null,
  allowHistorical = true,
}) {
  const exact = [headPrs, prs].flatMap((listed) => listed.filter((pr) => repoScopedPr(pr, repository)
    && pr.headRefName === ticket.branch
    && consistentObservations(listed.filter((other) => other?.number === pr.number), ticket.branch, repository)))
    .sort((a, b) => PR_STATE_RANK[a.state] - PR_STATE_RANK[b.state] || byRecency(a, b));
  if (exact[0]?.state === 'OPEN') return { pr: exact[0], matchedBy: 'head' };

  const observations = [...prs, ...headPrs, ...numberPrs];
  const priorBinding = previous?.pr === recorded?.number ? previous?.pr_binding : null;
  if (validNumber(recorded?.number) && sameRepo(recorded.repo, repo)
      && unverifiedPrNumber(previous) !== recorded.number
      && (!priorBinding || (sameRepo(priorBinding.repo, repository) && priorBinding.branch === recorded.head
        && priorBinding.ticket === id && priorBinding.number === recorded.number))) {
    const seen = observations.filter((pr) => pr?.number === recorded.number);
    const historicalLanding = previous?.pr === recorded.number && recorded.head !== ticket.branch
      && previous.status === 'merged' && validOid(previous.merge_sha)
      && hasPriorPrIdentity(previous, id, repo, repository);
    if (consistentObservations(seen, recorded.head, repository)
        && (!historicalLanding || seen.every((pr) => verifiesPriorLandedPr(previous, pr)))) {
      return { pr: seen.find((pr) => pr.mergeCommit?.oid) || seen[0], matchedBy: 'recorded' };
    }
  }
  if (exact.length) return { pr: exact[0], matchedBy: 'head' };
  if (allowHistorical && (!recorded || (recorded.number === previous?.pr && sameRepo(recorded.repo, repo)
      && recorded.head === (previous.pr_branch || previous.branch)))
      && hasPriorPrIdentity(previous, id, repo, repository)) {
    const seen = observations.filter((pr) => pr?.number === previous.pr);
    if (consistentObservations(seen, previous.pr_branch || previous.branch, repository)
        && seen.every((pr) => verifiesPriorLandedPr(previous, pr))) {
      return { pr: seen[0], matchedBy: 'previous-merged' };
    }
    if (previous.status === 'pr-open' && verifiesPrBinding(previous, id, repository) && validOid(previous.head_sha)
        && consistentObservations(seen, previous.pr_binding.branch, repository)) {
      return { pr: seen.find((pr) => pr.mergeCommit?.oid) || seen[0], matchedBy: 'previous-open' };
    }
  }
  return null;
}

module.exports = {
  matchTicketPr, matchPositiveTicketPr, hasPriorPrIdentity, verifiesPriorLandedPr, unverifiedPrNumber,
  verifiesPrBinding, validOid, sameRepo, titleSimilarity, PR_STATE_RANK,
};
