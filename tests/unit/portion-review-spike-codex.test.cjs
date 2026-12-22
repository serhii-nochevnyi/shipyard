'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portion-spike-codex-')));
const homedir = os.homedir;
os.homedir = () => home;
const codexHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = home;
process.on('exit', () => {
  os.homedir = homedir;
  if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome;
  fs.rmSync(home, { recursive: true, force: true });
});
delete process.env.SHIPYARD_ROLE_CHILD;
const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const context = require(path.join(scripts, 'codex-code-review-context.cjs'));
const target = require(path.join(scripts, 'architecture-target.cjs'));
const { fixture: archFixture, git, write } = require('./helpers/codex-arch-review-fixtures.cjs');

function epicFixture(statuses) {
  const f = archFixture();
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portion-spike-')));
  const project = path.join(parent, 'plain');
  fs.renameSync(f.root, project);
  const graphDir = path.join(project, '.planning/graph');
  const graph = JSON.parse(fs.readFileSync(path.join(graphDir, 'tickets.json')));
  const first = Object.keys(graph.tickets)[0];
  const row = graph.tickets[first];
  row.epic = 'epic/38-codex-arch-review'; row.human_checkpoint = false; row.files = ['src/reviewed.txt'];
  const ids = [first];
  for (const index of [2, 3, 4]) {
    const id = `T-38-0${index}`;
    graph.tickets[id] = { ...row, branch: `ticket/${id}`, plan: `.planning/phases/38-codex-arch-review/38-0${index}-PLAN.md` };
    write(project, graph.tickets[id].plan, fs.readFileSync(path.join(project, row.plan)));
    ids.push(id);
  }
  const state = {};
  ids.forEach((id, index) => {
    state[id] = { pr: 300 + index };
    if (statuses[index] !== undefined) state[id].status = statuses[index];
  });
  write(project, '.planning/graph/tickets.json', JSON.stringify(graph));
  write(project, '.planning/graph/delivery-state.json', JSON.stringify(state));
  write(project, 'src/reviewed.txt', Array.from({ length: 20 }, (_, i) => `const value${i} = ${i};`).join('\n') + '\n');
  git(project, ['add', '.']); git(project, ['commit', '-m', 'phase graph, ticket states and reviewed source']);
  const root = path.join(parent, 'epic');
  git(project, ['worktree', 'add', '-b', row.epic, root]);
  const storage = path.join(parent, 'storage'); fs.mkdirSync(storage, { mode: 0o700 });
  const pr = { ...f.pr, headRefName: row.epic, headRefOid: git(root, ['rev-parse', 'HEAD']) };
  const scope = () => ({ worktree: root, phase: 38, ticket: target.phaseBinding({ graph, state, phase: 38,
    repository: target.repositoryIdentity(root), pr: pr.number, head: pr.headRefOid, base: pr.baseRefOid, branch: row.epic }).subject });
  return { parent, scope, pr, graphDir, storage, ids };
}

function probe(statuses, { draft = true } = {}) {
  const f = epicFixture(statuses);
  try {
    const live = { ...f.pr, isDraft: draft };
    const options = { graphDir: f.graphDir, refreshGit: false, getPullRequest: () => live, storageRoot: f.storage,
      inflightDispatchId: crypto.randomUUID() };
    try {
      const value = context.prepare(f.scope(), { role: 'code-review', context: {}, signals: {} }, options);
      const statusesSeen = value.prepared.binding.ticketSet.map(entry => entry.evidence.status ?? null);
      return { accepted: true, ticketStatuses: statusesSeen };
    } catch (error) { return { accepted: false, code: error.code || null, message: error.message }; }
  } finally { fs.rmSync(f.parent, { recursive: true, force: true }); }
}

const CASES = [
  ['all merged', ['merged', 'merged', 'merged', 'merged'], ['merged', 'merged', 'merged', 'merged']],
  ['half merged', ['merged', 'merged', 'pr-open', 'pr-open'], ['merged', 'merged', 'pr-open', 'pr-open']],
  ['none merged', ['pr-open', 'pr-open', 'pr-open', 'pr-open'], ['pr-open', 'pr-open', 'pr-open', 'pr-open']],
  ['missing status', [undefined, 'merged', undefined, 'merged'], [null, 'merged', null, 'merged']],
];

for (const [name, statuses, seen] of CASES)
  test(`codex collect, draft epic PR, ${name}`, () => {
    const result = probe(statuses, { draft: true });
    console.log(`PROBE codex ${name} draft=true`, JSON.stringify(result));
    assert.deepEqual(result, { accepted: true, ticketStatuses: seen });
  });

test('codex collect, ready (non-draft) epic PR, half merged', () => {
  const result = probe(['merged', 'merged', 'pr-open', 'pr-open'], { draft: false });
  console.log('PROBE codex half merged draft=false', JSON.stringify(result));
  assert.deepEqual(result, { accepted: true, ticketStatuses: ['merged', 'merged', 'pr-open', 'pr-open'] });
});
