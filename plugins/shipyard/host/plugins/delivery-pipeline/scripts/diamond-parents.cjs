#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const repoKey = (row) => (row && row.repo) || null;

function nonPrimaryParents(id, tickets) {
  const row = (tickets || {})[id];
  if (!row) return [];
  return (row.depends_on || []).filter((d) => {
    const p = tickets[d];
    return p && d !== row.primary_parent && String(p.phase) === String(row.phase) && repoKey(p) === repoKey(row);
  });
}

function landedInEpic(id, tickets, state, epic) {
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
    const owner = Object.entries(tickets).find(([tid, o]) => tid !== cur && o.branch === s.merged_into
      && String(o.phase) === String(row.phase) && repoKey(o) === repoKey(row));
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

// @contract: a parent cascades only from a live same-phase branch; unknown or pending facts never resolve to one.
function cascadeCarrier(id, tickets, state, epic) {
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
      return t && t.branch ? { branch: t.branch, via: cur } : { reason: `${cur} is ${s.status} but carries no branch in the graph` };
    }
    if (s.status !== 'merged') return { reason: `${cur} is ${s.status}` };
    if (!s.merged_into) return { reason: `${cur} is merged but the branch it merged into was not recorded` };
    if (s.merged_into === epic) return { landed: true };
    const owner = Object.entries(tickets).find(([tid, o]) => tid !== cur && o.branch === s.merged_into && sameStack(row, o));
    if (!owner) return { reason: `${cur} merged into ${s.merged_into}, which is neither ${epic} nor a same-phase ticket branch` };
    if (visited.has(owner[0])) return { reason: `${cur} merged into ${s.merged_into}, which loops back through ${owner[0]}` };
    cur = owner[0];
  }
}

// @contract: the merge of a cascaded child waits until every non-primary parent is in the epic.
function diamondHold(id, tickets, state) {
  const row = (tickets || {})[id];
  if (!row || !row.epic) return null;
  for (const d of nonPrimaryParents(id, tickets)) {
    if (!(state || {})[d]) continue;
    const landed = landedInEpic(d, tickets, state, row.epic);
    if (landed.landed) continue;
    const carrier = cascadeCarrier(d, tickets, state, row.epic);
    return { parent: d, via: carrier.via || d, reason: landed.reason };
  }
  return null;
}

function cascadeRefs(id, tickets, graphDir) {
  const row = (tickets || {})[id];
  if (!row || !graphDir) return [];
  let entry;
  try {
    entry = (JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state.json'), 'utf8')) || {})[id];
  } catch {
    return [];
  }
  const listed = Array.isArray(entry && entry.cascade_merge) ? entry.cascade_merge : [];
  const stack = new Set(Object.entries(tickets).filter(([tid, o]) => tid !== id && sameStack(row, o) && o.branch)
    .map(([, o]) => o.branch));
  return [...new Set(listed.filter((branch) => typeof branch === 'string' && stack.has(branch)))];
}

function git(root, args, env) {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: env || process.env });
}

function scopeBase({ root, base, row, tickets, env, cascade = [] }) {
  const { resolveOriginRef } = require(path.join(__dirname, 'graph-dir.cjs'));
  const plain = { kind: 'ref', ref: base };
  if (!row || !row.epic) return plain;
  const id = Object.keys(tickets || {}).find((k) => tickets[k] === row);
  if (!id || !nonPrimaryParents(id, tickets).length) return plain;
  const merged = [];
  for (const name of [row.epic, ...cascade]) {
    const ref = resolveOriginRef(root, name, env);
    if (!ref) continue;
    const sha = git(root, ['rev-parse', '--verify', `${ref}^{commit}`], env).stdout.trim();
    if (!sha || git(root, ['merge-base', '--is-ancestor', sha, 'HEAD'], env).status !== 0) continue;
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

module.exports = { nonPrimaryParents, landedInEpic, cascadeCarrier, diamondHold, cascadeRefs, scopeBase };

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
  process.stdout.write(JSON.stringify({
    ticket, primary_parent: row.primary_parent || null, epic: row.epic || null,
    non_primary: nonPrimaryParents(ticket, tickets),
    cascade: cascadeRefs(ticket, tickets, graphDir),
  }) + '\n');
}
