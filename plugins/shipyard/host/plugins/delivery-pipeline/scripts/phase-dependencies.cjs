'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { repositoryIdentity } = require('./architecture-target.cjs');
const { createGraphRunStore } = require('./run-store.cjs');

function normalizeTicketId(id, phase) {
  if (id == null) return null;
  let value = String(id).trim();
  if (!value) return null;
  if (/^t-/i.test(value)) value = value.slice(2);
  else if (/^\d+$/.test(value) && phase != null) value = `${phase}-${value}`;
  const parts = value.split('-').map(part => /^\d+$/.test(part) ? part.padStart(2, '0') : part.toUpperCase());
  return `T-${parts.join('-')}`;
}

function phaseKey(phase) {
  return String(phase).replace(/^0+(?=\d+$)/, '');
}

function samePhase(left, right) {
  return phaseKey(left.phase) === phaseKey(right.phase);
}

function sameRepo(left, right) {
  return (left.repo || null) === (right.repo || null);
}

function refuse(code, message) {
  throw Object.assign(new Error(message), { code });
}

function readEpicRecords(graphDir) {
  try { fs.lstatSync(path.join(graphDir, 'runs')); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const records = Object.values(createGraphRunStore(graphDir).read().epics || {});
  if (records.length) {
    const repository = repositoryIdentity(graphDir);
    if (records.some(({ identity }) => identity.repository !== repository)) {
      refuse('SCOPE_MISMATCH', 'the run store belongs to a different canonical repository');
    }
    const membership = records.flatMap(record => record.membership.map(id => normalizeTicketId(id)));
    if (new Set(membership).size !== membership.length) {
      refuse('EPIC_MEMBERSHIP_MISMATCH', 'the run store assigns a ticket to more than one epic');
    }
  }
  return records;
}

// @contract: Retain active projection across owner expiry. Admission checks the current lease separately.
function readIndependentEpics(graphDir) {
  return new Set(readEpicRecords(graphDir).filter(record => record.mode === 'active'));
}

function assertPhaseDependencyAdmission(graphDir, ticketId, publishedTickets) {
  const id = normalizeTicketId(ticketId);
  const row = publishedTickets[id];
  if (!row) refuse('PHASE_DEPENDENCY_MODE_MISMATCH', `${id} is missing from the published graph`);
  const record = readEpicRecords(graphDir).find(({ membership }) => membership.some(member => normalizeTicketId(member) === id));
  if (record && phaseKey(record.identity.phase) !== phaseKey(row.phase)) {
    refuse('EPIC_MEMBERSHIP_MISMATCH', `${id} does not match its approved phase`);
  }
  if (record && (record.requested_mode || record.mode === 'draining' || record.mode === 'rollback')) {
    refuse('PHASE_DEPENDENCY_TRANSITION', `${id} is held during the epic mode transition`);
  }
  const mode = record?.mode === 'active' ? 'independent' : 'legacy';
  if ((row.dependency_mode ?? 'legacy') !== mode
      || (row.dependency_epoch ?? null) !== (mode === 'independent' ? record.owner.epoch : null)) {
    refuse('PHASE_DEPENDENCY_MODE_MISMATCH', `${id} needs a publication for its current dependency mode and owner epoch`);
  }
  const now = Date.now();
  if (mode === 'independent' && (record.owner.heartbeat_at > now || record.owner.expires_at <= now)) {
    refuse('PHASE_DEPENDENCY_OWNER_REQUIRED', `${id} needs a current epic owner lease`);
  }
}

// @contract: independentEpics contains verified active identities and approved membership for this graph.
function projectPhaseDependencies(declaredTickets, independentEpics = new Set()) {
  const tickets = {};
  const order = [];
  const ancestors = {};
  const samePhaseParents = {};
  const errors = [];
  const warnings = [];
  const result = { tickets, order, ancestors, samePhaseParents, errors, warnings };

  for (const [key, row] of Object.entries(declaredTickets)) {
    const id = normalizeTicketId(key);
    if (!id || Object.hasOwn(tickets, id)) {
      errors.push(`invalid or duplicate canonical ticket id: ${key}`);
      continue;
    }
    const declared = Object.hasOwn(row, 'declared_depends_on') ? row.declared_depends_on : row.depends_on ?? [];
    if (!Array.isArray(declared)) {
      errors.push(`${id}: declared dependencies must be an array`);
      continue;
    }
    const dependencies = new Set();
    for (const dependency of declared) {
      const dep = normalizeTicketId(dependency);
      if (dep == null) continue;
      if (dependencies.has(dep)) warnings.push(`${id}: depends_on lists ${dep} more than once — collapsed`);
      dependencies.add(dep);
    }
    tickets[id] = { ...row, declared_depends_on: [...dependencies] };
  }

  for (const [id, row] of Object.entries(tickets)) {
    for (const dep of row.declared_depends_on) {
      if (!Object.hasOwn(tickets, dep)) errors.push(`${id}: depends_on ${dep} does not exist`);
      else if (dep === id) errors.push(`${id}: depends_on includes itself`);
    }
  }
  if (errors.length) return result;

  const active = new Map();
  for (const epic of independentEpics) {
    for (const member of epic.membership) {
      const id = normalizeTicketId(member);
      if (!Object.hasOwn(tickets, id) || !samePhase(tickets[id], epic.identity) || active.has(id)) {
        errors.push(`${id}: does not match its approved independent epic membership`);
        continue;
      }
      active.set(id, epic);
    }
  }
  if (errors.length) return result;

  const ids = Object.keys(tickets).sort();
  const dependents = Object.fromEntries(ids.map(id => [id, []]));
  const remaining = {};
  for (const id of ids) {
    const row = tickets[id];
    const epic = active.get(id);
    row.dependency_mode = epic ? 'independent' : 'legacy';
    row.dependency_epoch = epic?.owner?.epoch ?? null;
    row.depends_on = row.declared_depends_on.filter(dep => !epic || samePhase(row, tickets[dep]));
    remaining[id] = row.depends_on.length;
    for (const dep of row.depends_on) dependents[dep].push(id);
  }

  const ready = ids.filter(id => remaining[id] === 0);
  while (ready.length) {
    const id = ready.shift();
    order.push(id);
    for (const child of dependents[id]) {
      if (--remaining[child] === 0) ready.push(child);
    }
    ready.sort();
  }
  if (order.length !== ids.length) {
    errors.push(`dependency cycle involving: ${ids.filter(id => remaining[id] > 0).join(', ')}`);
    return result;
  }

  for (const id of order) {
    const row = tickets[id];
    const reachable = new Set();
    row.wave = 1;
    for (const dep of row.depends_on) {
      reachable.add(dep);
      for (const ancestor of ancestors[dep]) reachable.add(ancestor);
      row.wave = Math.max(row.wave, tickets[dep].wave + 1);
    }
    ancestors[id] = reachable;
    const same = row.depends_on.filter(dep => samePhase(row, tickets[dep]) && sameRepo(row, tickets[dep]));
    samePhaseParents[id] = same;
    row.primary_parent = [...same].sort((a, b) => tickets[b].wave - tickets[a].wave || (a < b ? -1 : 1))[0] ?? null;
    row.pr_base = row.primary_parent ? tickets[row.primary_parent].branch : row.epic ?? null;
    row.cross_repo_deps = row.depends_on.filter(dep => !sameRepo(row, tickets[dep]));
    row.cross_phase_deps = row.depends_on.filter(dep => sameRepo(row, tickets[dep]) && !samePhase(row, tickets[dep]));
  }
  return result;
}

module.exports = {
  normalizeTicketId, samePhase, projectPhaseDependencies, readIndependentEpics, assertPhaseDependencyAdmission,
};
