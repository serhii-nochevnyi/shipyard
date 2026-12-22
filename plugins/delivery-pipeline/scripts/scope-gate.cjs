#!/usr/bin/env node
'use strict';

const { isDevelopmentArtifact } = require('./development-artifacts.cjs');

// scope-gate.cjs — does the branch's diff stay inside the ticket's declared
// `files_modified`?
//
//   scope-gate.cjs <ticket> --worktree <path> --base <ref> [--json]
//
// The conveyor had two gates around an executor and a hole between them. Gate 2
// validates the DECLARATION (every plan lists its paths, and unordered tickets
// do not collide). The "did work" gate checks that COMMITS EXIST. Nothing
// checked the thing both of those are about: that what the branch actually
// changed is what the ticket said it would. Run by hand against a real project
// this found three PRs in seconds, two of them genuinely dangerous.
//
// That gap matters more here than in an ordinary repo, because `files_modified`
// is not documentation — it is what makes "dependency-unordered tickets never
// collide" a checkable claim. A branch that edits outside it silently voids the
// guarantee for every ticket running in parallel beside it, and the collision
// surfaces later as a conflict, or worse, as a merge that quietly drops someone
// else's change.
//
// Blocking, like the did-work gate: an out-of-scope edit is either work that
// belongs to another ticket (escalate) or a plan that was wrong (re-plan). Both
// are decisions, and neither is "push it and see".

const path = require('path');
const { execFileSync } = require('child_process');

const rawArgv = process.argv.slice(2);
const extending = rawArgv[0] === 'extend';
const argv = extending ? rawArgv.slice(1) : rawArgv;
const asJson = argv.includes('--json');
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? null : argv[i + 1];
};
// `--graph` excluded like the other value-carrying flags: left out, a flag-first
// invocation makes the graph PATH the "ticket". Not generalized — --json is
// boolean, and a skip-after-any-flag rule would eat the ticket after it.
const VALUE_FLAGS = ['--worktree', '--base', '--graph', '--claim'];
const ticket = argv.find((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(argv[i - 1]));

function fail(msg, code = 2) {
  process.stderr.write(`scope-gate: ${msg}\n`);
  process.exit(code);
}

if (!ticket || !flag('worktree') || !flag('base')) {
  fail('usage: scope-gate.cjs <ticket> --worktree <path> --base <ref> [--graph <dir>] [--claim <successor>] [--json]');
}

const worktree = path.resolve(flag('worktree'));
const requestedBase = flag('base');

// Same resolution as base-merge: the graph belongs to the PROJECT, and the
// worktree this gate is pointed at may be a checkout with no `.planning/` of its
// own. Today the main loop calls this from the project, so it worked by luck of
// the caller rather than by construction.
const { loadTickets, resolveBaseRef, declaredFiles, extensionEligibility, readScopeExtensions, addScopeExtension } = require(path.join(__dirname, 'graph-dir.cjs'));
const { tickets, graphDir } = loadTickets(argv, worktree, 'scope-gate');

// origin/<base> when it exists, for the same reason as base-merge — measured
// against a bare stale local epic, this gate flagged the parent's files as a
// scope violation RIGHT AFTER a correct base merge: the false positive its own
// comment below names as the thing that gets a gate switched off. Deliberately
// resolved WITHOUT fetching: a blocking pre-publish gate must not grow a network
// dependency, so its staleness window is "since the last fetch" — which
// base-merge closes at the moment it matters.
const base = resolveBaseRef(worktree, requestedBase);
const t = tickets[ticket];
if (!t) fail(`ticket ${ticket} is not in the graph`);

let declared;
try {
  declared = declaredFiles(t, ticket, graphDir);
} catch (e) {
  fail(e.message);
}
if (!declared.length) fail(`ticket ${ticket} declares no files — Gate 2 should have rejected that graph`);

// The ONE ownership matcher, shared with Gate 2's overlap check and base-merge,
// so a path that satisfies one cannot fail another. The old test cut a
// declaration at its first wildcard and compared the stump as a directory
// prefix, which rejected this ticket's own legitimate edit to `src/fooBar.ts`
// under `src/foo*.ts` — a blocker on a correct branch, and the same wrong owner
// that made base-merge discard that edit (audit F01; ADR-004 D1).
const { parse: parseDecl, owns, GRAMMAR } = require(path.join(__dirname, 'path-owner.cjs'));

// No certainty, no verdict. Gate 2 rejects an entry the matcher cannot answer,
// so reaching this gate with one means the graph was never validated — and the
// same reasoning as the empty-declaration refusal above applies: guessing here
// either blocks correct work or waves through an undeclared edit.
const unanswerable = declared.filter((d) => parseDecl(d).error);
if (unanswerable.length) {
  fail(
    `ticket ${ticket} declares ${unanswerable.length} entr${unanswerable.length === 1 ? 'y' : 'ies'} the ownership ` +
    `matcher cannot answer exactly: ${unanswerable.map((d) => `"${d}"`).join(', ')} — Gate 2 should have rejected ` +
    `that graph (run validate-graph.cjs). ${GRAMMAR}.`
  );
}

const planned = Array.isArray(t.files) ? t.files : [];
const recorded = declared.filter((d) => !planned.includes(d));
const covered = (p) => planned.some((d) => owns(d, p)) || recorded.includes(p);

const { scopeBase, cascadeInputs } = require(path.join(__dirname, 'diamond-parents.cjs'));
let measured;
try {
  const claim = flag('claim');
  if (argv.includes('--claim') && (!/^successor-[a-f0-9-]{36}$/.test(claim || '')
      || argv.indexOf('--claim') !== argv.lastIndexOf('--claim'))) fail('scope claim must identify exactly one successor');
  const cascade = claim ? Object.entries(require('./deliver-dispatch.cjs').publicationScopePins({ graphDir, ticket, worktree, claim }))
    : cascadeInputs(ticket, tickets, graphDir, { worktree });
  measured = scopeBase({ root: worktree, base, row: t, tickets, cascade });
} catch (e) {
  fail(e.message);
}

let changed;
try {
  // Three dots: what the BRANCH added, not what the base did meanwhile. With two
  // dots a base that moved ahead would be reported as this ticket's work — the
  // gate would then block on other people's merged commits, which is exactly the
  // false positive that gets a gate switched off.
  const range = measured.kind === 'tree' ? [measured.tree, 'HEAD'] : [`${base}...HEAD`];
  const out = execFileSync('git', ['-C', worktree, 'diff', '--name-only', ...range], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  changed = out.split('\n').map((s) => s.trim()).filter(Boolean).filter(file => !isDevelopmentArtifact(file));
} catch (e) {
  fail(`git diff failed in ${worktree}: ${e.stderr ? String(e.stderr).trim() : e.message}`);
}

const outside = changed.filter((p) => !covered(p));
const result = { ticket, base, requested_base: requestedBase, worktree, changed: changed.length, declared, outside };
if (measured.kind === 'tree') {
  result.diamond_epic = measured.epic;
  if (measured.cascade && measured.cascade.length) result.cascade = measured.cascade;
}

if (extending) {
  const fs = require('fs');
  let stateRows = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(graphDir, 'delivery-state.json'), 'utf8'));
    stateRows = (parsed && parsed.tickets) || parsed || {};
  } catch { stateRows = {}; }
  const statusOf = (id) => (stateRows[id] && stateRows[id].status) || 'unknown';
  if (!outside.length) {
    if (asJson) console.log(JSON.stringify({ ticket, extended: [], extension: readScopeExtensions(graphDir)[ticket] || [], declared }, null, 2));
    else console.log(`scope-gate: ${ticket} — nothing is outside files_modified; no extension is needed`);
    process.exit(0);
  }
  let verdict;
  try {
    verdict = extensionEligibility({
      ticket, paths: outside, tickets, status: statusOf,
      existing: readScopeExtensions(graphDir)[ticket] || [],
      declaredOf: (id) => declaredFiles(tickets[id], id, graphDir),
    });
  } catch (e) {
    fail(e.message);
  }
  if (!verdict.ok) {
    if (asJson) console.log(JSON.stringify({ ticket, extended: [], refused: verdict.refused, declared }, null, 2));
    else {
      console.error(`scope-gate: ${ticket} — files_modified cannot be extended; nothing was recorded:`);
      for (const r of verdict.refused) console.error(`  - ${r.path}: ${r.reason}${r.detail ? ` (${r.detail})` : ''}`);
      console.error('This is a decision, not a retry: revert the edit and escalate, or re-plan with the path in it.');
    }
    process.exit(1);
  }
  let list;
  try {
    list = addScopeExtension(graphDir, ticket, outside, { tickets, status: statusOf });
  } catch (e) {
    fail(e.message, e.refused ? 1 : 2);
  }
  if (asJson) console.log(JSON.stringify({ ticket, extended: outside, extension: list, declared: declaredFiles(t, ticket, graphDir) }, null, 2));
  else console.log(`scope-gate: ${ticket} — files_modified extended by ${outside.length} exact file(s): ${outside.join(', ')}; the next attempt sees them`);
  process.exit(0);
}

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
  process.exit(outside.length ? 1 : 0);
}

if (!changed.length) {
  console.log(`scope-gate: ${ticket} — no changes against ${base} (the did-work gate is the one that should have caught this)`);
  process.exit(0);
}
if (!outside.length) {
  console.log(`scope-gate: ${ticket} OK — ${changed.length} changed path(s), all inside files_modified`);
  process.exit(0);
}

console.error(`scope-gate: ${ticket} — ${outside.length} of ${changed.length} changed path(s) are OUTSIDE files_modified:`);
for (const p of outside) console.error(`  - ${p}`);
console.error('');
console.error('declared:');
for (const d of declared) console.error(`  - ${d}`);
console.error('');
console.error('This is a decision, not a retry. Either the edit belongs to another ticket');
console.error('(revert it here and escalate: `files_modified` is what makes parallel tickets');
console.error('non-colliding, and an undeclared edit voids that for everyone running beside');
console.error('it), or the plan was wrong and the ticket needs re-planning with the path in');
console.error('it. Do NOT push and open the PR over this.');
console.error('If every outside path is an exact file that no unfinished ticket owns and none is protected, `scope-gate.cjs extend <ticket> --worktree <path> --base <ref> --graph <dir>` records up to three of them for the next attempt.');
process.exit(1);
