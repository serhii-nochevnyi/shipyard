'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  resolveTicketBase, ciRefreshMatchesGraph, retiredEpicBase, mergedParentBase, rootTicketBase,
} = require('../../plugins/delivery-pipeline/scripts/ticket-base.cjs');

function fixture(parentStatus = 'merged', boardBase = 'epic/43') {
  const parentBranch = 'ticket/T-43-06-parent';
  const parent = { branch: parentBranch, pr_base: 'epic/43', epic: 'epic/43', files: ['src/parent.js'] };
  const child = {
    branch: 'ticket/T-43-17-child', pr_base: parentBranch, primary_parent: 'T-43-06',
    epic: 'epic/43', files: ['src/child.js'],
  };
  return {
    parentBranch,
    graph: { tickets: { 'T-43-06': parent, 'T-43-17': child } },
    state: {
      'T-43-06': { branch: parentBranch, status: parentStatus, merged_into: parentStatus === 'merged' ? 'epic/43' : undefined },
      'T-43-17': { branch: child.branch, status: 'pending', base: boardBase },
    },
  };
}

test('uses the live epic when the canonical primary parent has merged', () => {
  const value = fixture();
  assert.equal(resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), 'epic/43');
});

test('keeps an available unmerged primary parent as the worktree base', () => {
  const value = fixture('pr-open', 'ticket/T-43-06-parent');
  assert.equal(resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), value.parentBranch);
});

test('refuses an unrelated requested ref before worktree creation', () => {
  const value = fixture();
  assert.throws(() => resolveTicketBase({
    ticket: 'T-43-17', requestedBase: 'main', graph: value.graph, state: value.state,
  }), { code: 'BASE_MISMATCH' });
});

test('refuses a live base that disagrees with the merged parent proof', () => {
  const value = fixture('merged', 'ticket/T-43-06-parent');
  assert.throws(() => resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), { code: 'BOARD_MISMATCH' });
});

test('refuses a child whose primary parent is not yet branchable', () => {
  const value = fixture('pending', 'epic/43');
  assert.throws(() => resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), { code: 'PARENT_NOT_READY' });
});

test('leaves legacy graphs without canonical branch metadata on their supplied base', () => {
  assert.equal(resolveTicketBase({
    ticket: 'T-01', requestedBase: 'main', graph: { tickets: { 'T-01': { files: ['src/a.js'] } } }, state: {},
  }), 'main');
});

const EPIC_MERGE = 'f'.repeat(40);

function retiredFixture(overrides = {}) {
  const value = fixture('merged', 'main');
  const proof = { number: 257, branch: 'epic/43', state: 'MERGED', base: 'main', merge_sha: EPIC_MERGE };
  value.state['T-43-06'].epic_pr = { ...proof, landed: false };
  Object.assign(value.state['T-43-17'], {
    status: 'pr-open', pr: 258, pr_base: 'main', integration_branch: 'main', epic: 'epic/43',
    epic_retired: { ...proof }, ...overrides,
  });
  return value;
}

function resolve(value, requestedBase = 'main') {
  return resolveTicketBase({ ticket: 'T-43-17', requestedBase, graph: value.graph, state: value.state });
}

test('a verified merged epic and a PR retargeted to the integration branch resolve the integration branch', () => {
  const value = retiredFixture();
  assert.equal(resolve(value), 'main');
  assert.equal(resolve(value, value.parentBranch), 'main');
  assert.equal(value.state['T-43-06'].merged_into, 'epic/43');
});

test('pinned CI base refresh accepts a canonical merged-parent or retired-epic base', () => {
  const ticket = 'T-43-17';
  const merged = fixture();
  assert.equal(ciRefreshMatchesGraph(ticket, 'epic/43', merged.graph.tickets, merged.state), true);
  assert.equal(ciRefreshMatchesGraph(ticket, merged.parentBranch, merged.graph.tickets, merged.state), false);
  const retired = retiredFixture();
  assert.equal(ciRefreshMatchesGraph(ticket, 'main', retired.graph.tickets, retired.state), true);
  retired.graph.tickets['T-43-06'].phase = 42;
  assert.equal(ciRefreshMatchesGraph(ticket, 'main', retired.graph.tickets, retired.state), false);
});

test('a merged parent inside a still-open epic keeps the epic as the base', () => {
  const value = fixture('merged', 'epic/43');
  Object.assign(value.state['T-43-17'], { status: 'pr-open', pr_base: 'epic/43', integration_branch: 'main' });
  assert.equal(resolve(value, 'epic/43'), 'epic/43');
  const retargeted = fixture('merged', 'main');
  Object.assign(retargeted.state['T-43-17'], { status: 'pr-open', pr_base: 'main', integration_branch: 'main' });
  assert.throws(() => resolve(retargeted), { code: 'BOARD_MISMATCH' });
});

test('an unverified epic retirement stays fail closed', () => {
  const unverified = {
    'closed-unmerged epic PR': (v) => { v.state['T-43-17'].epic_retired.state = 'CLOSED'; },
    'missing merge commit': (v) => { delete v.state['T-43-17'].epic_retired.merge_sha; },
    'epic merged elsewhere': (v) => { v.state['T-43-17'].epic_retired.base = 'release'; },
    'proof for another epic': (v) => { v.state['T-43-17'].epic_retired.branch = 'epic/44'; },
    'ticket PR still on the epic': (v) => { v.state['T-43-17'].pr_base = 'epic/43'; },
    'ticket already delivered': (v) => { v.state['T-43-17'].status = 'merged'; },
    'board lacks the integration branch': (v) => { delete v.state['T-43-17'].integration_branch; },
    'parent epic proof disagrees': (v) => { v.state['T-43-06'].epic_pr.number = 300; },
    'parent epic proof missing': (v) => { delete v.state['T-43-06'].epic_pr; },
    'parent epic proof other merge': (v) => { v.state['T-43-06'].epic_pr.merge_sha = 'e'.repeat(40); },
    'parent merged into another branch': (v) => { v.state['T-43-06'].merged_into = 'ticket/other'; },
  };
  for (const [name, mutate] of Object.entries(unverified)) {
    const value = retiredFixture();
    mutate(value);
    assert.throws(() => resolve(value), { code: 'BOARD_MISMATCH' }, name);
  }
});

test('an unreadable primary parent stays fail closed after the epic retired', () => {
  const value = retiredFixture();
  delete value.state['T-43-06'];
  assert.throws(() => resolve(value), { code: 'BOARD_MISMATCH' });
  const child = value.graph.tickets['T-43-17'];
  assert.equal(retiredEpicBase(child, value.state['T-43-17'], undefined), null);
});

test('every consumer helper agrees on the retired-epic base', () => {
  const value = retiredFixture();
  const child = value.graph.tickets['T-43-17'];
  const board = value.state['T-43-17'];
  assert.equal(mergedParentBase(child, board, value.state['T-43-06']), 'main');
  assert.equal(mergedParentBase(child, { ...board, epic_retired: undefined }, value.state['T-43-06']), 'epic/43');
  const root = { branch: 'ticket/T-43-01-root', pr_base: 'epic/43', epic: 'epic/43' };
  assert.equal(rootTicketBase(root, board), 'main');
  assert.equal(rootTicketBase(root, { ...board, pr_base: 'epic/43' }), 'epic/43');
  assert.equal(rootTicketBase({ ...root, pr_base: 'ticket/foreign' }, board), 'ticket/foreign');
});

function undeliveredFixture(status, parentMergedInto) {
  const value = retiredFixture();
  const child = value.state['T-43-17'];
  child.status = status;
  delete child.pr;
  delete child.pr_base;
  if (parentMergedInto === 'main') {
    value.state['T-43-06'].merged_into = 'main';
    delete value.state['T-43-06'].epic_pr;
  }
  return value;
}

test('a ticket without a PR leaves a verified merged epic for the integration branch', () => {
  for (const status of ['pending', 'branched']) {
    for (const mergedInto of ['epic/43', 'main']) {
      const value = undeliveredFixture(status, mergedInto);
      assert.equal(resolve(value, value.parentBranch), 'main', `${status}/${mergedInto}`);
    }
  }
});

test('a parent merged into the integration branch without a retired-epic proof fails closed', () => {
  for (const boardBase of ['main', 'epic/43']) {
    const value = undeliveredFixture('pending', 'main');
    delete value.state['T-43-17'].epic_retired;
    value.state['T-43-17'].base = boardBase;
    assert.throws(() => resolve(value, value.parentBranch), { code: 'BOARD_MISMATCH' }, boardBase);
    const child = value.graph.tickets['T-43-17'];
    assert.equal(mergedParentBase(child, value.state['T-43-17'], value.state['T-43-06']), null);
  }
});

function stackFixture(destinationStatus, boardBase) {
  const value = fixture('merged', boardBase);
  const destination = 'ticket/T-43-09-destination';
  value.graph.tickets['T-43-09'] = { branch: destination, pr_base: 'epic/43', epic: 'epic/43', files: ['src/destination.js'] };
  value.state['T-43-06'].merged_into = destination;
  value.state['T-43-09'] = { branch: destination, status: destinationStatus,
    ...(destinationStatus === 'merged' ? { merged_into: 'epic/43' } : {}) };
  return { ...value, destination };
}

test('an open stack board row alone cannot authorize a landing base', () => {
  const value = stackFixture('pr-open', 'ticket/T-43-09-destination');
  assert.throws(() => resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), { code: 'BASE_PROOF_REQUIRED' });
});

test('a board that flattens that landing to the epic is refused', () => {
  const value = stackFixture('pr-open', 'epic/43');
  assert.throws(() => resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), { code: 'BOARD_MISMATCH' });
});

test('once the destination ticket lands in the epic, the epic is the base again', () => {
  const value = stackFixture('merged', 'epic/43');
  assert.equal(resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), 'epic/43');
});

test('a marker-only destination cannot flatten a verified landing to the epic', () => {
  const value = stackFixture('merged', 'epic/43');
  value.state['T-43-09'].matched_by = 'marker';
  assert.throws(() => resolveTicketBase({
    ticket: 'T-43-17', requestedBase: value.parentBranch, graph: value.graph, state: value.state,
  }), { code: 'BOARD_MISMATCH' });
});

const REPO = 'acme/shipyard';
const GRAPH_DIR = '/trusted/project/.planning/graph';
const CHILD = 'T-43-17';
const PARENT = 'T-43-06';
const CARRIER = 'T-43-09';
const HISTORICAL = 'ticket/T-43-06-old-slug';
const HEAD = 'a'.repeat(40);
const LANDING = 'b'.repeat(40);
const CARRIER_HEAD = 'c'.repeat(40);

function bindPr(value, ticket, { number, branch, oid, base, matchedBy = 'recorded' }) {
  const row = value.state[ticket];
  Object.assign(row, {
    repo: REPO, pr: number, pr_branch: branch, head_sha: oid, pr_base: base, matched_by: matchedBy,
    pr_binding: { ticket, repo: REPO, number, branch },
  });
}

function boundFixture(landing = false) {
  const value = landing ? stackFixture('pr-open', 'ticket/T-43-09-destination') : fixture('pr-open', HISTORICAL);
  for (const [id, row] of Object.entries(value.graph.tickets)) {
    Object.assign(row, { repo: REPO, phase: '43' });
    value.state[id].repo = REPO;
  }
  const branch = landing ? value.destination : HISTORICAL;
  const ref = `refs/remotes/origin/${branch}`;
  value.ref = ref;
  bindPr(value, PARENT, { number: 31, branch: HISTORICAL, oid: HEAD });
  value.authority = { graphDir: GRAPH_DIR, ticket: CHILD, repo: REPO };
  const tip = landing ? CARRIER_HEAD : HEAD;
  value.git = { resolveRef: (name) => name === ref ? tip : null,
    isAncestor: (ancestor, descendant) => ancestor === LANDING && descendant === tip };
  if (landing) {
    value.state[PARENT].merge_sha = LANDING;
    bindPr(value, CARRIER, { number: 32, branch, oid: CARRIER_HEAD, base: 'epic/43', matchedBy: 'head' });
    value.authority.handoff = {
      parent: { ticket: PARENT, number: 31, branch: HISTORICAL },
      landingOid: LANDING,
      target: branch,
      carrier: { ticket: CARRIER, number: 32, branch, headOid: CARRIER_HEAD, base: 'epic/43' },
      childBases: { [CHILD]: branch },
    };
  }
  return value;
}

function resolveBound(value, requestedBase = value.parentBranch) {
  return resolveTicketBase({
    ticket: CHILD, requestedBase, graph: value.graph, state: value.state, graphDir: GRAPH_DIR,
    authority: value.authority, git: value.git, strict: true,
  });
}

test('strict preparation pins the positively bound renamed open parent', () => {
  const value = boundFixture();
  const result = resolveBound(value);
  assert.equal(result.base, HISTORICAL);
  assert.equal(result.ref, value.ref);
  assert.equal(result.oid, HEAD);
  assert.deepEqual(result.proof, { kind: 'open-parent', repo: REPO, ticket: PARENT, number: 31, branch: HISTORICAL });
  assert.throws(() => resolveBound(value, HISTORICAL), { code: 'BASE_MISMATCH' });
});

test('strict preparation pins an independently confirmed same-phase landing carrier', () => {
  const value = boundFixture(true);
  const result = resolveBound(value);
  assert.equal(result.base, value.destination);
  assert.equal(result.ref, value.ref);
  assert.equal(result.oid, CARRIER_HEAD);
  assert.equal(result.proof.kind, 'stack-landing');
  assert.equal(result.proof.landingOid, LANDING);
  assert.deepEqual(result.proof.carrier, value.authority.handoff.carrier);
});

test('CI refresh requires authority, exact base, and ancestry for an open landing carrier', () => {
  const value = boundFixture(true);
  const { graph, state, destination, authority, git } = value;
  const matches = proof => ciRefreshMatchesGraph(CHILD, destination, graph.tickets, state, proof);
  const landings = new Map([[31, { branch: HISTORICAL, into: destination, merge: LANDING, head: HEAD }]]);
  const verified = { graphDir: GRAPH_DIR,
    authority: { ...authority, confirmLanding: (id, landing) => id === PARENT && landing.merge === LANDING },
    git: { ...git, readLanding: number => landings.get(number) } };
  assert.equal(matches(), false);
  assert.equal(matches(() => verified), true);
  assert.equal(matches(() => ({ ...verified, authority: { ...authority, confirmLanding: () => false } })), false);
  assert.equal(matches(() => ({ ...verified, git: { ...verified.git, resolveRef: () => HEAD } })), false);
  assert.equal(matches(() => ({ ...verified, git: { ...verified.git, isAncestor: () => false } })), false);
  state[PARENT].merged_into = 'epic/43';
  landings.get(31).into = 'epic/43';
  assert.equal(matches(() => verified), true);
  state[CHILD].base = state[CHILD].pr_base = 'epic/43';
  const direct = { ...verified,
    git: { ...verified.git, resolveRef: ref => ref === 'refs/remotes/origin/epic/43' ? CARRIER_HEAD : null } };
  assert.equal(ciRefreshMatchesGraph(CHILD, 'epic/43', graph.tickets, state, () => direct), true);
  assert.equal(ciRefreshMatchesGraph(CHILD, 'epic/43', graph.tickets, state,
    () => ({ ...direct, git: { ...direct.git, isAncestor: () => false } })), false);
  state[CHILD].base = state[CHILD].pr_base = destination;
  state[PARENT].merged_into = destination;
  landings.get(31).into = destination;
  const nextId = 'T-43-10';
  const nextBase = 'ticket/T-43-10-final';
  graph.tickets[nextId] = { ...graph.tickets[CARRIER], branch: nextBase };
  state[nextId] = { branch: nextBase, status: 'branched', repo: REPO, base: 'epic/43' };
  state[CHILD].base = state[CHILD].pr_base = nextBase;
  Object.assign(state[CARRIER], { status: 'merged', merged_into: nextBase, merge_sha: HEAD });
  landings.set(32, { branch: destination, into: nextBase, merge: HEAD, head: CARRIER_HEAD });
  const chain = { ...verified,
    authority: { ...authority, confirmLanding: (id, landing) => [PARENT, CARRIER].includes(id)
      && state[id].merge_sha === landing.merge },
    git: { ...verified.git, resolveRef: ref => ref === `refs/remotes/origin/${nextBase}` ? LANDING : null,
      isAncestor: (from, to) => (from === LANDING && to === CARRIER_HEAD) || (from === HEAD && to === LANDING) } };
  assert.equal(ciRefreshMatchesGraph(CHILD, nextBase, graph.tickets, state, () => chain), true);
  landings.get(32).head = HEAD;
  assert.equal(ciRefreshMatchesGraph(CHILD, nextBase, graph.tickets, state, () => chain), false);
});

test('legacy create selects a committed carrier before inspecting its local tracking ref', () => {
  const value = boundFixture(true);
  const { handoff, ...authority } = value.authority;
  const input = { ticket: CHILD, requestedBase: value.parentBranch, graph: value.graph, state: value.state,
    graphDir: GRAPH_DIR, authority: { ...authority, legacyPublication: true }, forCreate: true };
  const selected = resolveTicketBase(input);
  assert.equal(selected.oid, CARRIER_HEAD);
  assert.equal(selected.proof.landingOid, LANDING);
  assert.deepEqual(selected.proof.carrier, handoff.carrier);
  assert.throws(() => resolveTicketBase({ ...input, forCreate: false, git: { resolveRef: () => HEAD } }),
    { code: 'BASE_REF_MISMATCH' });
  assert.throws(() => resolveTicketBase({ ...input, authority }), { code: 'BASE_PROOF_REQUIRED' });
  value.state[CARRIER].pr_binding.repo = 'other/shipyard';
  assert.throws(() => resolveTicketBase(input), { code: 'BASE_PROOF_REQUIRED' });
});

test('strict preparation retains the local root base for a foreign dependency', () => {
  const value = boundFixture();
  value.graph.tickets[PARENT].repo = 'other/shipyard';
  value.graph.tickets[CHILD].pr_base = 'epic/43';
  value.state[CHILD].base = 'epic/43';
  value.git.resolveRef = (ref) => ref === 'refs/remotes/origin/epic/43' ? HEAD : null;
  assert.deepEqual(resolveBound(value, 'epic/43'), {
    base: 'epic/43', ref: 'refs/remotes/origin/epic/43', oid: HEAD, proof: null,
  });
});

test('strict preparation refuses stale or conflicting open-parent evidence', () => {
  const cases = {
    'wrong graph': (v) => { v.authority.graphDir = '/other/.planning/graph'; },
    'wrong claim ticket': (v) => { v.authority.ticket = PARENT; },
    'wrong repository': (v) => { v.authority.repo = 'other/shipyard'; },
    'canonical base in a foreign repository': (v) => {
      v.graph.tickets[PARENT].repo = 'other/shipyard';
      v.state[CHILD].base = v.parentBranch;
    },
    'wrong parent repository': (v) => { v.state[PARENT].pr_binding.repo = 'other/shipyard'; },
    'different parent ticket': (v) => { v.state[PARENT].pr_binding.ticket = CARRIER; },
    'wrong PR number': (v) => { v.state[PARENT].pr++; },
    'no positive match': (v) => { v.state[PARENT].matched_by = 'marker'; },
    'unproven renamed branch': (v) => { delete v.state[PARENT].pr_binding; },
    'arbitrary child base': (v) => { v.state[CHILD].base = 'ticket/unrelated'; },
    'stale OID': (v) => { v.git.resolveRef = () => LANDING; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const value = boundFixture();
    mutate(value);
    assert.throws(() => resolveBound(value), /ticket T-43-17/, name);
  }
});

test('strict preparation refuses incomplete or conflicting stack-landing evidence', () => {
  const cases = {
    'no handoff': (v) => { delete v.authority.handoff; },
    'wrong target': (v) => { v.authority.handoff.target = 'epic/43'; },
    'unconfirmed child base': (v) => { delete v.authority.handoff.childBases[CHILD]; },
    'retargeted child PR': (v) => { Object.assign(v.state[CHILD], { status: 'pr-open', pr_base: 'main' }); },
    'different parent PR': (v) => { v.authority.handoff.parent.number++; },
    'wrong merge OID': (v) => { v.authority.handoff.landingOid = HEAD; },
    'wrong carrier': (v) => { v.authority.handoff.carrier.number++; },
    'closed carrier': (v) => { v.state[CARRIER].status = 'branched'; },
    'wrong carrier base': (v) => { v.state[CARRIER].pr_base = 'main'; },
    'stale carrier head': (v) => { v.git.resolveRef = () => HEAD; },
    'landing absent from carrier ancestry': (v) => { v.git.isAncestor = () => false; },
    'cross-phase target': (v) => { v.graph.tickets[CARRIER].phase = '44'; },
    'ambiguous carrier branch': (v) => {
      v.graph.tickets['T-43-10'] = { ...v.graph.tickets[CARRIER] };
    },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const value = boundFixture(true);
    mutate(value);
    assert.throws(() => resolveBound(value), /ticket T-43-17/, name);
  }
});
