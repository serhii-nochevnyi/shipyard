'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PHASE, TICKET, git, write, setupRepository, hostOptions, cleanupFixture, ticketRow, recordTickets, mergedPr } = require('./helpers/claude-role-fixtures.cjs');
const { createClaudeRoleHost, REQUEST_SCHEMA } = require('../../plugins/delivery-pipeline/scripts/claude-role-host.cjs');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portion-spike-claude-')));
const homedir = os.homedir;
os.homedir = () => home;
process.on('exit', () => { os.homedir = homedir; fs.rmSync(home, { recursive: true, force: true }); });
delete process.env.SHIPYARD_ROLE_CHILD;

function epicFixture() {
  const fixture = setupRepository('arch-review');
  fixture.kind = 'code-review';
  const epic = `epic/${PHASE}`;
  git(fixture.root, ['branch', '-m', epic]);
  fixture.branch = epic;
  const graph = JSON.parse(fs.readFileSync(path.join(fixture.root, '.planning/graph/tickets.json')));
  Object.assign(graph.tickets[TICKET], { branch: fixture.ticketBranch, epic, risk: 'low', human_checkpoint: false, critical: false });
  write(fixture.root, '.planning/graph/tickets.json', JSON.stringify(graph));
  const entries = [2, 3, 4].map(index => {
    const { id, row } = ticketRow(fixture, index, `ticket/extra-${index}`, epic);
    return { id, row, pr: mergedPr(fixture, 100 + index, id, row.branch, epic, fixture.head, fixture.head) };
  });
  recordTickets(fixture, entries);
  fixture.extra = entries.map(entry => entry.id);
  return fixture;
}

function setStatuses(fixture, statuses) {
  const file = path.join(fixture.root, '.planning/graph/delivery-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  [TICKET, ...fixture.extra].forEach((id, index) => {
    if (statuses[index] === undefined) delete state[id].status; else state[id].status = statuses[index];
  });
  write(fixture.root, '.planning/graph/delivery-state.json', JSON.stringify(state));
  git(fixture.root, ['add', '.planning']);
  git(fixture.root, ['commit', '--allow-empty', '-m', 'chore: ticket states']);
  fixture.head = git(fixture.root, ['rev-parse', 'HEAD']);
}

async function probe(statuses, { draft = false } = {}) {
  const fixture = epicFixture();
  try {
    setStatuses(fixture, statuses);
    let launches = 0;
    const options = hostOptions(fixture, { onLaunch() { launches++; } });
    const live = { number: 101, state: 'OPEN', isDraft: draft, title: 'epic', body: '', headRefName: fixture.branch,
      headRefOid: fixture.head, baseRefName: 'main', baseRefOid: fixture.base, mergedAt: null, mergeCommit: null, reviewDecision: null };
    options.getPullRequest = () => live;
    const request = { schema: REQUEST_SCHEMA, role: 'code-review', worktree: fixture.root, phase: PHASE, pr: 101 };
    try {
      await createClaudeRoleHost(options).run(request);
      return { accepted: true, launches };
    } catch (error) { return { accepted: false, launches, code: error.code || null, message: error.message }; }
  } finally { cleanupFixture(fixture); }
}

const CASES = [
  ['all merged', ['merged', 'merged', 'merged', 'merged']],
  ['half merged', ['merged', 'merged', 'pr-open', 'pr-open']],
  ['none merged', ['pr-open', 'pr-open', 'pr-open', 'pr-open']],
  ['missing status', [undefined, 'merged', undefined, 'merged']],
];

for (const [name, statuses] of CASES)
  test(`claude prepareCodeReview, draft epic PR, ${name}`, async () => {
    const result = await probe(statuses, { draft: true });
    console.log(`PROBE claude ${name} draft=true`, JSON.stringify(result));
    assert.deepEqual(result, { accepted: true, launches: 1 });
  });

test('claude prepareCodeReview, ready (non-draft) epic PR, half merged', async () => {
  const result = await probe(['merged', 'merged', 'pr-open', 'pr-open'], { draft: false });
  console.log('PROBE claude half merged draft=false', JSON.stringify(result));
  assert.deepEqual(result, { accepted: true, launches: 1 });
});
