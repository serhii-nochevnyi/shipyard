#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sameRepo, validOid, verifiesPrBinding } = require('./ticket-pr-match.cjs');

const repoKey = (row) => (row && row.repo) || null;

function nonPrimaryParents(id, tickets) {
  const row = (tickets || {})[id];
  if (!row) return [];
  return (row.depends_on || []).filter((d) => {
    const p = tickets[d];
    return p && d !== row.primary_parent && String(p.phase) === String(row.phase) && repoKey(p) === repoKey(row);
  });
}

function landedInEpic(id, tickets, state, epic, repository = repoKey(tickets?.[id])) {
  const row = (tickets || {})[id];
  const visited = new Set();
  let cur = id;
  for (;;) {
    visited.add(cur);
    const s = (state || {})[cur];
    if (!s) return { landed: false, reason: `${cur} has no entry in delivery state` };
    if (s.status !== 'merged') return { landed: false, reason: `${cur} is ${s.status}` };
    if (!s.merged_into) return { landed: false, reason: `${cur} is merged but the branch it merged into was not recorded` };
    if (s.merged_into === epic) return { landed: true };
    const owner = carrierOwner(s.merged_into, cur, row, tickets, state, repository);
    if (!owner) return { landed: false, reason: `${cur} merged into ${s.merged_into}, which is neither ${epic} nor a same-phase ticket branch` };
    if (visited.has(owner[0])) return { landed: false, reason: `${cur} merged into ${s.merged_into}, which loops back through ${owner[0]}` };
    const next = (state || {})[owner[0]];
    if (!next || next.status !== 'merged') {
      return { landed: false, reason: `${cur} merged into ${s.merged_into}, and ${owner[0]} is ${next ? next.status : 'unknown'} — not yet in ${epic}` };
    }
    cur = owner[0];
  }
}

const LIVE = new Set(['branched', 'pr-open']);

function sameStack(row, other) {
  return Boolean(other) && String(other.phase) === String(row.phase) && repoKey(other) === repoKey(row);
}

function observedAlias(id, row, board, repository) {
  const branch = board?.pr_branch;
  return row && typeof branch === 'string' && /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.startsWith('-')
    && !branch.startsWith('refs/') && !branch.includes('..') && branch !== row.branch && branch !== row.epic
    && ['pr-open', 'merged'].includes(board.status)
    && board.branch === row.branch && sameRepo(repoKey(row), repoKey(board)) && validOid(board.head_sha)
    && verifiesPrBinding(board, id, repository) ? branch : null;
}

function carrierOwner(branch, except, row, tickets, state, repository) {
  const matches = Object.entries(tickets).filter(([id, candidate]) => sameStack(row, candidate)
    && (candidate.branch === branch || state?.[id]?.pr_branch === branch));
  if (matches.length !== 1) return null;
  const [id, candidate] = matches[0];
  return id !== except && (candidate.branch === branch || observedAlias(id, candidate, state?.[id], repository) === branch)
    ? matches[0] : null;
}

// @contract: a parent cascades only from a live same-phase branch; unknown or pending facts never resolve to one.
function cascadeCarrier(id, tickets, state, epic, repository = repoKey(tickets?.[id])) {
  const row = (tickets || {})[id];
  if (!row) return { reason: `${id} is not in the graph` };
  const visited = new Set();
  let cur = id;
  for (;;) {
    visited.add(cur);
    const s = (state || {})[cur];
    const t = tickets[cur];
    if (!s) return { reason: `${cur} has no entry in delivery state` };
    if (LIVE.has(s.status)) {
      const branch = s.pr_branch && s.pr_branch !== t?.branch ? observedAlias(cur, t, s, repository) : t?.branch;
      return branch && carrierOwner(branch, null, row, tickets, state, repository)?.[0] === cur
        ? { branch, via: cur } : { reason: `${cur} is ${s.status} but has no unambiguous branch identity` };
    }
    if (s.status !== 'merged') return { reason: `${cur} is ${s.status}` };
    if (!s.merged_into) return { reason: `${cur} is merged but the branch it merged into was not recorded` };
    if (s.merged_into === epic) return { landed: true };
    const owner = carrierOwner(s.merged_into, cur, row, tickets, state, repository);
    if (!owner) return { reason: `${cur} merged into ${s.merged_into}, which is neither ${epic} nor a same-phase ticket branch` };
    if (visited.has(owner[0])) return { reason: `${cur} merged into ${s.merged_into}, which loops back through ${owner[0]}` };
    cur = owner[0];
  }
}

// @contract: the merge of a cascaded child waits until every non-primary parent is in the epic.
function diamondHold(id, tickets, state) {
  const row = (tickets || {})[id];
  if (!row || !row.epic) return null;
  const child = state?.[id];
  const boundRepo = child?.pr_binding?.repo;
  const repository = repoKey(row) || (child?.branch === row.branch && sameRepo(repoKey(row), repoKey(child))
    && verifiesPrBinding(child, id, boundRepo) ? boundRepo : null);
  for (const d of nonPrimaryParents(id, tickets)) {
    if (!(state || {})[d]) continue;
    const landed = landedInEpic(d, tickets, state, row.epic, repository);
    if (landed.landed) continue;
    const carrier = cascadeCarrier(d, tickets, state, row.epic, repository);
    return { parent: d, via: carrier.via || d, reason: landed.reason };
  }
  return null;
}

function cascadeInputs(id, tickets, graphDir, { state, repository, worktree } = {}) {
  const row = (tickets || {})[id];
  if (!row || !graphDir) return [];
  let board = state;
  if (!board) {
    try { board = JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state.json'), 'utf8')); }
    catch { return []; }
  }
  const listedIn = source => Array.isArray(source?.[id]?.cascade_merge)
    ? [...new Set(source[id].cascade_merge.filter(branch => typeof branch === 'string'))] : [];
  const listed = listedIn(board);
  const stack = Object.entries(tickets).filter(([tid, candidate]) => tid !== id && sameStack(row, candidate) && candidate.branch);
  const canonical = new Set(stack.map(([, candidate]) => candidate.branch));
  const claimed = branch => stack.some(([tid, candidate]) => candidate.branch !== branch && board?.[tid]?.pr_branch === branch);
  if (!listed.some(branch => !canonical.has(branch) || claimed(branch))) return listed.map(branch => [branch, null]);

  const refuse = branch => {
    throw Object.assign(new Error(`ticket ${id} has no verified same-phase carrier for ${branch}`), { code: 'BASE_PROOF_REQUIRED' });
  };
  if (!state) {
    const { readPublished } = require('./wait-events.cjs');
    const publication = readPublished({ graphDir });
    if (!publication.ok) {
      const unverified = listed.find(claimed);
      if (unverified) refuse(unverified);
      return listed.filter(branch => canonical.has(branch)).map(branch => [branch, null]);
    }
    board = publication.state;
    if (JSON.stringify(listedIn(board)) !== JSON.stringify(listed)) refuse(listed[0]);
  }
  const { normalizeOrigin } = require('./repo-resolve.cjs');
  const originRepo = root => {
    const origin = git(root, ['remote', 'get-url', '--all', 'origin']);
    return origin.status === 0 ? normalizeOrigin(origin.stdout) : null;
  };
  const expectedRepo = repoKey(row) || originRepo(path.resolve(graphDir, '..', '..'));
  const executionRepo = repository ?? (worktree && originRepo(worktree));
  const carriers = new Set(nonPrimaryParents(id, tickets)
    .map(parent => cascadeCarrier(parent, tickets, board, row.epic, expectedRepo).via));
  return listed.map(branch => {
    if (canonical.has(branch) && !claimed(branch)) return [branch, null];
    const owner = carrierOwner(branch, id, row, tickets, board, expectedRepo);
    const observed = owner && board[owner[0]];
    if (!executionRepo || !sameRepo(expectedRepo, executionRepo) || !owner || !carriers.has(owner[0])
        || observed?.status !== 'pr-open' || observedAlias(owner[0], owner[1], observed, expectedRepo) !== branch) refuse(branch);
    return [branch, observed.head_sha.toLowerCase()];
  });
}

function cascadeRefs(id, tickets, graphDir, options) {
  return cascadeInputs(id, tickets, graphDir, options).map(([branch]) => branch);
}

function git(root, args, env) {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: env || process.env });
}

function scopeBase({ root, base, row, tickets, env, cascade = [] }) {
  const { findOriginCommit } = require(path.join(__dirname, 'graph-dir.cjs'));
  const plain = { kind: 'ref', ref: base };
  if (!row || !row.epic) return plain;
  const id = Object.keys(tickets || {}).find((k) => tickets[k] === row);
  if (!id || !nonPrimaryParents(id, tickets).length) return plain;
  const merged = [];
  for (const [name, pin] of new Map([[row.epic, null], ...cascade])) {
    const origin = pin ? null : findOriginCommit(root, name, env);
    if (!pin && !origin) continue;
    const ref = origin?.ref || `origin/${name}`;
    const sha = pin ? git(root, ['rev-parse', '--verify', `${pin}^{commit}`], env).stdout.trim() : origin.oid;
    if (!sha || pin && sha !== pin || git(root, ['merge-base', '--is-ancestor', sha, 'HEAD'], env).status !== 0) {
      if (pin) throw new Error(`diamond scope base: the worktree does not contain the committed carrier head for ${ref}`);
      continue;
    }
    if (git(root, ['merge-base', '--is-ancestor', sha, base], env).status === 0) continue;
    merged.push({ ref, sha, epic: name === row.epic });
  }
  if (!merged.length) return plain;
  let commit = git(root, ['rev-parse', '--verify', `${base}^{commit}`], env).stdout.trim();
  let tree = null;
  for (const { ref, sha } of merged) {
    const mt = git(root, ['merge-tree', '--write-tree', commit, sha], env);
    tree = (mt.stdout || '').split('\n')[0].trim();
    if (mt.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) {
      throw new Error(`diamond scope base: merging ${ref} into ${base} does not yield a clean tree ` +
        `(git merge-tree exited ${mt.status}) — refusing rather than measuring against ${base} alone`);
    }
    const ct = git(root, ['commit-tree', tree, '-p', commit, '-p', sha, '-m', 'shipyard scope base'], env);
    commit = (ct.stdout || '').trim();
    if (ct.status !== 0 || !commit) throw new Error(`diamond scope base: could not record the merged scope base for ${ref}`);
  }
  const epicMerge = merged.find((m) => m.epic);
  return { kind: 'tree', tree, epic: epicMerge ? epicMerge.ref : null, cascade: merged.filter((m) => !m.epic).map((m) => m.ref) };
}

module.exports = { nonPrimaryParents, landedInEpic, cascadeCarrier, diamondHold, cascadeInputs, cascadeRefs, scopeBase };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const ticket = argv.find((a, i) => i > 0 && !a.startsWith('--') && argv[i - 1] !== '--graph');
  if (argv[0] !== 'non-primary' || !ticket) {
    process.stderr.write('usage: diamond-parents.cjs non-primary <ticket> [--graph <dir>] --json\n');
    process.exit(2);
  }
  const { loadTickets } = require(path.join(__dirname, 'graph-dir.cjs'));
  const { tickets, graphDir } = loadTickets(argv, process.cwd(), 'diamond-parents');
  const row = tickets[ticket];
  if (!row) {
    process.stderr.write(`diamond-parents: ticket ${ticket} is not in the graph\n`);
    process.exit(2);
  }
  try {
    const inherited = cascadeInputs(ticket, tickets, graphDir, { worktree: process.cwd() });
    process.stdout.write(JSON.stringify({
      ticket, primary_parent: row.primary_parent || null, epic: row.epic || null,
      non_primary: nonPrimaryParents(ticket, tickets), cascade: inherited.map(([branch]) => branch),
      cascade_heads: Object.fromEntries(inherited.filter(([, head]) => head)),
    }) + '\n');
  } catch (error) {
    process.stderr.write(`diamond-parents: ${error.message}\n`);
    process.exitCode = 13;
  }
}
