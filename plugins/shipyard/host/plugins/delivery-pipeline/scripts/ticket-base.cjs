#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 8 * 1024 * 1024;

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function refusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function repoOf(row) {
  return typeof row.repo === 'string' && row.repo.trim() ? row.repo.trim() : null;
}

const MERGE_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const validOid = (value) => typeof value === 'string' && MERGE_SHA.test(value);
const UNDELIVERED = new Set(['pending', 'branched']);

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// @contract: only the epic's own MERGED PR into its integration branch, with a merge sha, retires it.
function retiredEpicProof(proof, epic) {
  return object(proof) && nonEmpty(epic) && Number.isSafeInteger(proof.number) && proof.number > 0
    && proof.state === 'MERGED' && proof.branch === epic && nonEmpty(proof.base) && proof.base !== epic
    && validOid(proof.merge_sha);
}

// @contract: leave the epic only for a proven retired epic; an open PR must already target its integration branch.
function retiredEpicBase(row, board, parentState = null) {
  if (!object(row) || !object(board)) return null;
  const proof = board.epic_retired;
  if (!retiredEpicProof(proof, row.epic) || board.integration_branch !== proof.base) return null;
  if (board.status === 'pr-open' ? board.pr_base !== proof.base : !UNDELIVERED.has(board.status)) return null;
  if (parentState === null) return row.pr_base === row.epic ? proof.base : null;
  if (!object(parentState) || parentState.status !== 'merged') return null;
  if (parentState.merged_into === proof.base) return proof.base;
  if (parentState.merged_into !== row.epic) return null;
  const parentProof = parentState.epic_pr;
  if (!object(parentProof) || parentProof.number !== proof.number || parentProof.state !== 'MERGED'
      || parentProof.branch !== row.epic || parentProof.base !== proof.base
      || (parentProof.merge_sha !== undefined && parentProof.merge_sha !== proof.merge_sha)) return null;
  return proof.base;
}

// @contract: a parent merged outside its epic is a valid base only once the board proves that epic retired.
function mergedParentBase(row, board, parentState) {
  const retired = retiredEpicBase(row, board, parentState);
  if (retired) return retired;
  return !nonEmpty(row.epic) || parentState.merged_into === row.epic ? parentState.merged_into : null;
}

function stackLanding(parentId, row, tickets, stateMap, repository) {
  const { sameRepo, verifiesPrBinding } = require('./ticket-pr-match.cjs');
  const into = stateMap[parentId] && stateMap[parentId].merged_into;
  if (!nonEmpty(into) || into === row.epic) return null;
  const stack = {};
  const stackState = {};
  for (const [id, ticket] of Object.entries(tickets)) {
    if (!object(ticket)) continue;
    const observed = stateMap[id];
    stack[id] = ticket;
    if (!object(observed) || observed.branch !== ticket.branch || !sameRepo(repoOf(observed), repoOf(ticket))
        || markerOnly(observed)) continue;
    if (observed.pr_branch && observed.pr_branch !== ticket.branch) {
      if (!verifiesPrBinding(observed, id, repository ?? repoOf(ticket) ?? observed.pr_binding?.repo)) continue;
      stack[id] = { ...ticket, branch: observed.pr_branch };
    }
    stackState[id] = observed;
  }
  const owners = Object.values(stack).filter((candidate) => object(candidate) && candidate.branch === into
    && repoOf(candidate) === repoOf(row) && String(candidate.phase) === String(tickets[parentId].phase));
  if (owners.length !== 1) return null;
  const { cascadeCarrier } = require('./diamond-parents.cjs');
  return cascadeCarrier(parentId, stack, stackState, row.epic);
}

function rootTicketBase(row, board) {
  return retiredEpicBase(row, board) || row.pr_base;
}

function markerOnly(row) {
  const { unverifiedPrNumber } = require('./ticket-pr-match.cjs');
  const unverified = unverifiedPrNumber(row);
  return row.matched_by === 'marker' || row.matched_by === 'legacy-marker'
    || (unverified !== null && unverified === row.pr);
}

function requireAuthority(ticket, graphDir, row, board, authority) {
  const { sameRepo } = require('./ticket-pr-match.cjs');
  if (!nonEmpty(graphDir) || !nonEmpty(authority?.graphDir) || authority.graphDir !== graphDir
      || authority.ticket !== ticket || !/^[\w.-]+\/[\w.-]+$/.test(authority.repo || '')
      || !sameRepo(repoOf(board), repoOf(row)) || (repoOf(row) && !sameRepo(repoOf(row), authority.repo))) {
    throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} has no preparation authority for this graph and repository`);
  }
}

function originRef(ticket, base) {
  if (!/^[\w./-]+$/.test(base) || base.startsWith('-') || base.includes('..')) {
    throw refusal('BOARD_MISMATCH', `ticket ${ticket} has an invalid base branch`);
  }
  return `refs/remotes/origin/${base}`;
}

function pinnedRef(ticket, base, git, expected = null) {
  const ref = originRef(ticket, base);
  const oid = git?.resolveRef?.(ref);
  if (!validOid(oid) || (expected !== null && oid !== expected)) {
    throw refusal('BASE_REF_MISMATCH', `ticket ${ticket} base ${ref} does not resolve to the verified commit`);
  }
  return { base, ref, oid };
}

function boundPr(ticket, id, canonical, board, repo) {
  const { sameRepo, verifiesPrBinding } = require('./ticket-pr-match.cjs');
  if (!object(board) || board.branch !== canonical.branch || !sameRepo(repoOf(board), repoOf(canonical))
      || !verifiesPrBinding(board, id, repo)) {
    throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} has no positive PR identity for ${id}`);
  }
  return { ticket: id, number: board.pr, branch: board.pr_binding.branch };
}

function selectStackLanding({
  ticket, row, board, parentId, parent, parentState, landing, tickets, state, authority, strict,
}) {
  const parentPr = boundPr(ticket, parentId, parent, parentState, authority.repo);
  const carrier = landing.via;
  const carrierRow = tickets[carrier];
  const carrierBoard = state[carrier];
  const branch = landing.branch;
  if (!validOid(parentState.merge_sha) || parentState.merged_into !== branch
      || (board.status === 'pr-open' && board.pr_base !== branch) || carrier === ticket
      || !nonEmpty(String(row.phase ?? '')) || String(row.phase) !== String(parent.phase)
      || String(row.phase) !== String(carrierRow.phase)
      || repoOf(carrierRow) !== repoOf(row) || carrierRow.epic !== row.epic || parent.epic !== row.epic
      || carrierBoard?.status !== 'pr-open') {
    throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} has no confirmed handoff onto its open same-phase stack`);
  }
  const carrierPr = boundPr(ticket, carrier, carrierRow, carrierBoard, authority.repo);
  const headOid = carrierBoard.head_sha;
  const base = carrierBoard.pr_base;
  if (carrierPr.branch !== branch || !validOid(headOid) || !nonEmpty(base) || base === branch
      || base !== (carrierBoard.base ?? carrierRow.pr_base)) {
    throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} has no verified open carrier head and base`);
  }
  if (strict || !authority.legacyPublication) {
    const handoff = authority.handoff;
    const confirmed = handoff?.carrier;
    if (handoff?.parent?.ticket !== parentPr.ticket || handoff.parent.number !== parentPr.number
        || handoff.parent.branch !== parentPr.branch || handoff.landingOid !== parentState.merge_sha
        || handoff.target !== branch || !Object.hasOwn(handoff.childBases ?? {}, ticket) || handoff.childBases[ticket] !== branch
        || confirmed?.ticket !== carrier || confirmed.number !== carrierPr.number || confirmed.branch !== branch
        || confirmed.headOid !== headOid || confirmed.base !== base) {
      throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} handoff conflicts with the current carrier PR`);
    }
  }
  return {
    base: branch, ref: originRef(ticket, branch), oid: headOid,
    proof: {
      kind: 'stack-landing', repo: authority.repo, parent: parentPr, landingOid: parentState.merge_sha,
      carrier: { ...carrierPr, headOid, base },
    },
  };
}

// @contract: Strict callers supply authority and Git observations from the bound graph and fenced claim.
function resolveTicketBase({ ticket, requestedBase, graph, state, graphDir, authority, git, strict = false, forCreate = false }) {
  if (typeof ticket !== 'string' || !ticket.trim()) {
    throw refusal('TICKET_REQUIRED', 'ticket id is required');
  }
  if (typeof requestedBase !== 'string' || !requestedBase.trim()) {
    throw refusal('BASE_REQUIRED', 'requested base is required');
  }
  if (!object(graph) || !object(graph.tickets)) {
    throw refusal('GRAPH_UNAVAILABLE', 'canonical ticket graph is unavailable');
  }
  const row = graph.tickets[ticket];
  if (!object(row) || typeof row.branch !== 'string' || typeof row.pr_base !== 'string') {
    if (strict) throw refusal('GRAPH_UNAVAILABLE', `ticket ${ticket} has no canonical branch and base`);
    return forCreate ? { base: requestedBase } : requestedBase;
  }

  const board = object(state) && object(state.tickets) ? state.tickets[ticket] : state && state[ticket];
  if (!object(board)) {
    throw refusal('BOARD_UNAVAILABLE', `ticket ${ticket} has no live delivery-board row`);
  }
  if (board.branch !== row.branch) {
    throw refusal('BOARD_MISMATCH', `ticket ${ticket} delivery-board branch differs from the canonical graph`);
  }
  if (typeof board.base !== 'string' || !board.base.trim()) {
    throw refusal('BOARD_UNAVAILABLE', `ticket ${ticket} has no live base on the delivery board`);
  }

  const parentId = typeof row.primary_parent === 'string' ? row.primary_parent : null;
  const parent = parentId && graph.tickets[parentId];
  const stateMap = object(state) && object(state.tickets) ? state.tickets : state;
  const parentState = parentId && stateMap[parentId];
  if (strict) {
    requireAuthority(ticket, graphDir, row, board, authority);
    if (parentId && !object(parent)) {
      throw refusal('BOARD_MISMATCH', `ticket ${ticket} has no canonical primary parent row`);
    }
  }
  if (requestedBase !== row.pr_base && (strict || requestedBase !== board.base)) {
    throw refusal('BASE_MISMATCH', `ticket ${ticket} requested base ${requestedBase} differs from its canonical or authorized live base`);
  }
  let resolution;
  if (parentId && object(parent) && repoOf(parent) === repoOf(row)) {
    if (parent.branch !== row.pr_base || !object(parentState) || parentState.branch !== parent.branch) {
      throw refusal('BOARD_MISMATCH', `ticket ${ticket} primary parent differs between the graph and delivery board`);
    }
    if (markerOnly(parentState)) {
      throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} primary parent has only a marker match`);
    }
    if (parentState.status === 'merged') {
      const landing = stackLanding(parentId, row, graph.tickets, stateMap, authority?.repo);
      const base = landing?.branch || (landing?.landed ? row.epic : mergedParentBase(row, board, parentState));
      if (!nonEmpty(parentState.merged_into) || board.base !== base) {
        throw refusal('BOARD_MISMATCH', `ticket ${ticket} live base does not match its merged primary parent`);
      }
      if (landing?.branch) {
        requireAuthority(ticket, graphDir, row, board, authority);
        resolution = selectStackLanding({
          ticket, row, board, parentId, parent, parentState, landing, tickets: graph.tickets, state: stateMap, authority, strict,
        });
      } else if (strict) {
        boundPr(ticket, parentId, parent, parentState, authority.repo);
      }
    } else if (parentState.status === 'branched' || parentState.status === 'pr-open') {
      const base = parentState.status === 'pr-open' ? (parentState.pr_branch ?? parent.branch) : parent.branch;
      if (board.base !== base) {
        throw refusal('BOARD_MISMATCH', `ticket ${ticket} live base does not match its available primary parent`);
      }
      if (parentState.status === 'pr-open' && (strict || base !== parent.branch)) {
        requireAuthority(ticket, graphDir, row, board, authority);
        const identity = boundPr(ticket, parentId, parent, parentState, authority.repo);
        if (!validOid(parentState.head_sha) || !nonEmpty(String(row.phase ?? '')) || String(row.phase) !== String(parent.phase)) {
          throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} has no verified same-phase parent head commit`);
        }
        resolution = {
          base, ref: originRef(ticket, base), oid: parentState.head_sha,
          proof: { kind: 'open-parent', repo: authority.repo, ...identity },
        };
      }
    } else {
      throw refusal('PARENT_NOT_READY', `ticket ${ticket} primary parent ${parentId} is ${parentState.status || 'unavailable'}`);
    }
  } else if (strict) {
    if ((parent && row.pr_base === parent.branch) || board.base !== rootTicketBase(row, board)) {
      throw refusal('BOARD_MISMATCH', `ticket ${ticket} live base does not match its canonical root base in this repository`);
    }
  }
  // @contract: The guarded create must fetch the selected branch and verify its pin and ancestry.
  if (forCreate && !strict) return resolution || { base: board.base };
  if (resolution) {
    pinnedRef(ticket, resolution.base, git, resolution.oid);
    if (resolution.proof.kind === 'stack-landing' && git?.isAncestor?.(resolution.proof.landingOid, resolution.oid) !== true) {
      throw refusal('BASE_ANCESTRY_MISMATCH', `ticket ${ticket} landing commit is missing from the verified carrier`);
    }
  }
  if (!strict) return board.base;
  return resolution || { ...pinnedRef(ticket, board.base, git), proof: null };
}

function ciLandingMatches({ ticket, requestedBase: base, graph: { tickets }, state, graphDir, authority, git }) {
  const row = tickets[ticket];
  requireAuthority(ticket, graphDir, row, state[ticket], authority);
  if (!git?.readLanding || tickets[row.primary_parent]?.branch !== row.pr_base) return false;
  const retiring = retiredEpicBase(row, state[ticket], state[row.primary_parent]) === base;
  const direct = state[row.primary_parent]?.merged_into === base;
  const members = Object.entries(tickets).filter(([id, member]) => id !== ticket
    && member.epic === row.epic && String(member.phase) === String(row.phase) && repoOf(member) === repoOf(row));
  const ownerOf = branch => {
    const owners = members.filter(([, member]) => member.branch === branch);
    return owners.length === 1 ? owners[0][0] : null;
  };
  const { oid } = pinnedRef(ticket, base, git);
  if (!direct && !retiring && base !== row.epic) {
    const carrierId = ownerOf(base);
    const carrier = state[carrierId];
    if (carrier?.branch !== base || !['pr-open', 'branched'].includes(carrier.status)) return false;
    if (carrier.status === 'pr-open') {
      if (boundPr(ticket, carrierId, tickets[carrierId], carrier, authority.repo).branch !== base
          || carrier.head_sha !== oid) return false;
    }
  }
  const seen = new Set();
  let id = row.primary_parent;
  let previous;
  while (id && !seen.has(id)) {
    seen.add(id);
    const member = tickets[id];
    const current = state[id];
    if (ownerOf(member.branch) !== id || current?.status !== 'merged' || !validOid(current.merge_sha)) return false;
    const binding = boundPr(ticket, id, member, current, authority.repo);
    const live = git.readLanding(binding.number);
    if (live?.branch !== binding.branch || live.into !== current.merged_into || live.merge !== current.merge_sha
        || !validOid(live.head) || (previous && !git.isAncestor(previous, live.head))) return false;
    if (authority.confirmLanding && !authority.confirmLanding(id, live)) return false;
    if (live.into === base) return git.isAncestor(live.merge, oid) === true;
    if (live.into === row.epic) {
      if (!retiring) return git.isAncestor(live.merge, oid) === true;
      const retirement = state[ticket].epic_retired;
      const retired = git.readLanding(retirement.number);
      return retired?.branch === row.epic && retired.into === base && retired.merge === retirement.merge_sha
        && validOid(retired.head) && git.isAncestor(live.merge, retired.head) === true
        && git.isAncestor(retired.merge, oid) === true;
    }
    previous = live.merge;
    id = ownerOf(live.into);
  }
  return false;
}

function ciRefreshMatchesGraph(ticket, base, tickets, state, carrierProof) {
  const rows = object(state?.tickets) ? state.tickets : state;
  const row = tickets[ticket];
  const board = rows?.[ticket];
  if (!row?.branch || board?.branch !== row.branch || !nonEmpty(row.pr_base)
      || (board.pr_base || board.base) !== base || (board.base && board.base !== base)) return false;
  if (!row.primary_parent) return rootTicketBase(row, board) === base;
  const parent = tickets[row.primary_parent];
  if (!parent || repoOf(parent) !== repoOf(row) || String(parent.phase) !== String(row.phase)) return false;
  const compatible = board.base ? rows : { ...rows, [ticket]: { ...board, base } };
  const input = { ticket, requestedBase: base, graph: { tickets }, state: compatible };
  const merged = rows[row.primary_parent]?.status === 'merged';
  try { if (resolveTicketBase(input) !== base) return false; }
  catch (error) {
    if (!['BASE_PROOF_REQUIRED', 'BOARD_MISMATCH'].includes(error.code) || !carrierProof) return false;
    if (!merged) {
      try { return resolveTicketBase({ ...input, ...carrierProof() }) === base; }
      catch { return false; }
    }
  }
  if (!merged || !carrierProof) return true;
  try { return ciLandingMatches({ ...input, ...carrierProof() }); }
  catch { return false; }
}

function readJson(file, label) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') {
      const code = label === 'delivery board' ? 'BOARD_UNAVAILABLE' : 'GRAPH_UNAVAILABLE';
      throw refusal(code, `${label} is missing: ${file}`);
    }
    throw refusal('GRAPH_UNAVAILABLE', `cannot inspect ${label}: ${error.message}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) {
    throw refusal('GRAPH_UNAVAILABLE', `${label} must be a bounded regular file`);
  }
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw refusal('GRAPH_UNAVAILABLE', `cannot parse ${label}: ${error.message}`); }
}

// @contract: a base that rests on an open carrier is proven from the committed board and this worktree's origin.
function liveBaseProof({ ticket, graph, state, graphDir: selected, strict = false, worktree = process.cwd() }) {
  const row = graph.tickets?.[ticket];
  const stateMap = state.tickets || state;
  const parent = graph.tickets?.[row?.primary_parent];
  const parentState = stateMap[row?.primary_parent];
  const needsStackProof = object(parent) && repoOf(parent) === repoOf(row)
    && (parentState?.status === 'merged' && stackLanding(row.primary_parent, row, graph.tickets, stateMap)?.branch
      || parentState?.status === 'pr-open' && parentState.pr_branch !== undefined && parentState.pr_branch !== parentState.branch);
  if (!strict && !needsStackProof) return null;
  const graphDir = fs.realpathSync(selected);
  const { readPublished } = require('./wait-events.cjs');
  const published = readPublished({ graphDir });
  if (!published.ok) throw refusal('BOARD_UNAVAILABLE', `ticket ${ticket} needs a committed delivery-board snapshot`);
  const { runBounded } = require('./command-runner.cjs');
  const { normalizeOrigin } = require('./repo-resolve.cjs');
  const { sameRepo } = require('./ticket-pr-match.cjs');
  const runGit = (args, cwd = worktree) => runBounded('git', ['-C', cwd, ...args], { timeoutMs: 10000 });
  const originOf = (cwd) => {
    const origin = runGit(['remote', 'get-url', 'origin'], cwd);
    return origin.status === 0 ? normalizeOrigin(origin.stdout) : null;
  };
  const repo = originOf(worktree);
  const expectedRepo = row && (repoOf(row) || originOf(path.resolve(graphDir, '..', '..')));
  if (!repo || !sameRepo(repo, expectedRepo)) {
    throw refusal('BASE_PROOF_REQUIRED', `ticket ${ticket} worktree repository differs from the selected graph`);
  }
  return {
    graphDir, state: published.state,
    authority: { graphDir, ticket, repo, legacyPublication: !strict },
    git: {
      resolveRef(ref) {
        const result = runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
        return result.status === 0 ? result.stdout.trim() : null;
      },
      isAncestor(ancestor, descendant) {
        return runGit(['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
      },
    },
  };
}

// @contract: every host reads a delivery base here, so worktree, launch and drift checks cannot disagree.
function liveTicketBase(input) {
  return resolveTicketBase({ ...input, ...liveBaseProof(input) });
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (!['--graph-dir', '--ticket', '--requested-base', '--strict', '--claim', '--for-create'].includes(flag)) {
      throw refusal('USAGE', `unknown argument ${flag}`);
    }
    const key = flag.slice(2).replace(/-/g, '_');
    if (Object.hasOwn(values, key)) throw refusal('USAGE', `repeated argument ${flag}`);
    if (flag === '--strict' || flag === '--for-create') {
      values[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value?.trim() || value.startsWith('-')) throw refusal('USAGE', `${flag} needs a value`);
    values[key] = value;
    index++;
  }
  return values;
}

function cli() {
  try {
    const [command, ...argv] = process.argv.slice(2);
    if (command !== 'resolve') throw refusal('USAGE', 'usage: ticket-base.cjs resolve --graph-dir <dir> --ticket <id> --requested-base <ref> [--strict | --claim <attempt> | --for-create]');
    const values = parseArgs(argv);
    if (!values.graph_dir || !values.ticket || !values.requested_base) {
      throw refusal('USAGE', 'resolve requires --graph-dir, --ticket and --requested-base');
    }
    if (values.for_create && (values.strict || values.claim) || values.strict && values.claim) {
      throw refusal('USAGE', 'base verification modes are mutually exclusive');
    }
    if (values.claim) {
      const { resolveClaimBase } = require('./epic-admission.cjs');
      const selected = resolveClaimBase({
        graphDir: values.graph_dir, ticket: values.ticket, requestedBase: values.requested_base, claim: values.claim,
      });
      process.stdout.write(`${JSON.stringify(selected)}\n`);
      return;
    }
    let graphDir = path.resolve(values.graph_dir);
    const graph = readJson(path.join(graphDir, 'tickets.json'), 'ticket graph');
    const row = object(graph) && object(graph.tickets) && graph.tickets[values.ticket];
    if (!values.strict && (!object(row) || typeof row.branch !== 'string' || typeof row.pr_base !== 'string')) {
      process.stdout.write(`${values.for_create ? JSON.stringify({ base: values.requested_base }) : values.requested_base}\n`);
      return;
    }
    let state = readJson(path.join(graphDir, 'delivery-state.json'), 'delivery board');
    const proof = liveBaseProof({ ticket: values.ticket, graph, state, graphDir, strict: values.strict });
    if (proof) ({ graphDir, state } = proof);
    const { authority, git } = proof || {};
    const resolved = resolveTicketBase({
      ticket: values.ticket, requestedBase: values.requested_base, graph, state, graphDir, authority, git, strict: values.strict,
      forCreate: values.for_create,
    });
    process.stdout.write(`${values.strict || values.for_create ? JSON.stringify(resolved) : resolved}\n`);
  } catch (error) {
    process.stderr.write(`ticket-base: ${error.code || 'ERROR'}: ${error.message}\n`);
    process.exitCode = error.code === 'USAGE' ? 2 : 1;
  }
}

module.exports = { resolveTicketBase, liveTicketBase, ciRefreshMatchesGraph, retiredEpicProof, retiredEpicBase, mergedParentBase, rootTicketBase, MAX_BYTES };

if (require.main === module) cli();
