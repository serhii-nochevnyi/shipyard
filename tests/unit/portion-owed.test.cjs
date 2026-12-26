'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'portion-owed-')));
const homedir = os.homedir;
os.homedir = () => home;
process.on('exit', () => { os.homedir = homedir; fs.rmSync(home, { recursive: true, force: true }); });
delete process.env.SHIPYARD_ROLE_CHILD;
const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const flow = require(path.join(scripts, 'phase-code-review.cjs'));
const core = require(path.join(scripts, 'code-review-core.cjs'));
const { fixture: artifactFixture } = require('../fixtures/code-review/artifact-fixture.cjs');

function withFlowDependencies(overrides, run) {
  const Module = require('node:module');
  const filename = require.resolve(path.join(scripts, 'phase-code-review.cjs'));
  const originalLoad = Module._load, originalModule = require.cache[filename];
  delete require.cache[filename];
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === filename && Object.hasOwn(overrides, request)) return overrides[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try { return run(require(filename)); }
  finally {
    Module._load = originalLoad;
    delete require.cache[filename];
    if (originalModule) require.cache[filename] = originalModule;
  }
}

function fixture() {
  const f = artifactFixture();
  f.graph.epics = { '052': { branch: f.branch, phaseDir: f.phase, repos: [null] } };
  Object.assign(f.graph.tickets['T-52-01'], { branch: 'feat/review-ticket', repo: null, phaseDir: f.phase });
  fs.writeFileSync(path.join(f.root, '.planning/config.json'),
    JSON.stringify({ git: { base_branch: 'main' }, delivery_pipeline: { code_review: 'hold' } }));
  f.state['T-52-01'].status = 'open';
  f.writeGraph();
  const live = () => ({ number: 52, state: 'OPEN', headRefName: f.branch, headRefOid: f.git(['rev-parse', 'HEAD']),
    baseRefName: 'main', baseRefOid: f.base });
  const input = extra => ({ phase: 52, phaseDirectory: f.phase, pr: 52, worktree: f.root, graphDir: f.graphDir,
    live: live(), runtime: 'claude', ...extra });
  const options = { cwd: f.root, graphDir: f.graphDir, defaultBranch: 'main', getPullRequest: live };
  const commit = (name, lines) => {
    fs.writeFileSync(path.join(f.root, name), 'x\n'.repeat(lines));
    f.git(['add', name]); f.git(['commit', '--quiet', '-m', 'add ' + name]);
  };
  return { ...f, live, input, options, commit };
}

test('pure: the threshold is three quarters of each part budget', () => {
  assert.equal(core.PORTION_OWED_PERCENT, 75);
  for (const runtime of ['claude', 'codex']) {
    const budget = core.PART_BUDGET[runtime];
    assert.equal(core.portionOwed({ changes: [], budget }).threshold, Math.ceil(budget * 75 / 100));
  }
});

test('pure: changeWeight and pathGroups share one weight', () => {
  assert.equal(core.changeWeight({ additions: 3, deletions: 2 }), 6);
  assert.equal(core.changeWeight({ additions: null, deletions: null }), 1);
  const changes = [{ additions: 3, deletions: 2 }, { additions: 0, deletions: 7 }, { additions: null, deletions: null }]
    .map((row, index) => ({ ...row, old_path: null, new_path: `d/f${index}.js`, paths: [`d/f${index}.js`] }));
  const [group] = core.pathGroups(changes, 1000);
  assert.equal(group.changes.length, 3);
  assert.equal(core.portionOwed({ changes, budget: 1000 }).weight, 6 + 8 + 1);
  assert.equal(15, changes.reduce((sum, change) => sum + core.changeWeight(change), 0));
});

test('pure: reasons by precedence at the exact boundary', () => {
  const budget = core.PART_BUDGET.codex, threshold = Math.ceil(budget * 0.75);
  const rows = weight => [{ additions: weight - 1, deletions: 0 }];
  assert.deepEqual(core.portionOwed({ changes: rows(threshold - 1), budget }),
    { owed: false, reason: 'below-threshold', weight: threshold - 1, threshold });
  assert.deepEqual(core.portionOwed({ changes: rows(threshold), budget }),
    { owed: true, reason: 'owed', weight: threshold, threshold });
  assert.equal(core.portionOwed({ changes: [], budget }).reason, 'no-delta');
  assert.equal(core.portionOwed({ changes: [], budget, outstanding: true }).reason, 'outstanding');
  assert.equal(core.portionOwed({ changes: rows(threshold * 2), budget, outstanding: true }).owed, false);
});

test('verb: no pr reports no-open-epic-pr without any git call', () => {
  const answer = flow.portionStatus({ runtime: 'claude', phase: 52 }, {});
  assert.equal(answer.reason, 'no-open-epic-pr');
  assert.equal(answer.owed, false);
});

test('verb: a runtime other than claude or codex is a usage error', () => {
  assert.throws(() => flow.portionStatus({ runtime: 'other', pr: 52 }), { code: 'USAGE' });
  assert.throws(() => flow.portionStatus({ pr: 52 }), { code: 'USAGE' });
});

test('verb: every ticket merged means a final review is due', () => {
  const f = fixture();
  try {
    f.state['T-52-01'].status = 'merged'; f.writeGraph();
    assert.equal(flow.portionStatus(f.input(), f.options).reason, 'final-review-due');
  } finally { f.cleanup(); }
});

test('verb: owed exactly at the threshold, with since at the merge base', () => {
  const f = fixture();
  try {
    const first = flow.portionStatus(f.input({ runtime: 'codex' }), f.options);
    assert.equal(first.reason, 'no-delta');
    const { threshold } = core.portionOwed({ changes: [], budget: core.PART_BUDGET.codex });
    f.commit('big.txt', threshold - 2);
    const below = flow.portionStatus(f.input({ runtime: 'codex' }), f.options);
    assert.deepEqual([below.reason, below.owed, below.weight], ['below-threshold', false, threshold - 1]);
    f.commit('big.txt', threshold - 1);
    const owed = flow.portionStatus(f.input({ runtime: 'codex' }), f.options);
    assert.deepEqual([owed.reason, owed.owed, owed.weight, owed.threshold], ['owed', true, threshold, threshold]);
    assert.equal(owed.since, f.git(['merge-base', f.base, 'HEAD']));
    assert.equal(owed.head, f.git(['rev-parse', 'HEAD']));
    assert.equal(flow.portionStatus(f.input({ runtime: 'codex', outstanding: 'yes' }), f.options).reason, 'outstanding');
    assert.deepEqual(fs.readdirSync(home), []);
  } finally { f.cleanup(); }
});

test('verb: the CLI prints the JSON and exits 0, and refuses a bad runtime with 2', () => {
  const f = fixture();
  try {
    const bin = path.join(f.root, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho '${JSON.stringify(f.live())}'\n`, { mode: 0o755 });
    const run = extra => spawnSync(process.execPath, [path.join(scripts, 'phase-code-review.cjs'), 'portion-owed', f.phase,
      '--phase', '52', '--pr', '52', '--graph', f.graphDir, '--worktree', f.root, ...extra],
    { encoding: 'utf8', env: { ...process.env, HOME: home, PATH: bin + path.delimiter + process.env.PATH } });
    const ok = run(['--runtime', 'codex', '--outstanding', 'no']);
    assert.equal(ok.status, 0, ok.stderr);
    const printed = JSON.parse(ok.stdout);
    assert.equal(printed.schema, 'shipyard.phase-code-review-portion.v1');
    assert.deepEqual(printed, flow.portionStatus(f.input({ runtime: 'codex', outstanding: 'no' }), f.options));
    assert.equal(run([]).status, 2);
    assert.equal(run(['--runtime', 'other']).status, 2);
    assert.equal(run(['--runtime', 'codex', '--outstanding', 'maybe']).status, 2);
  } finally { f.cleanup(); }
});

test('verb: a portion limit and a delta base come from roundLookup', () => {
  const f = fixture();
  try {
    f.commit('a.txt', 40);
    const earlier = f.git(['rev-parse', 'HEAD']);
    f.commit('b.txt', 10);
    const real = require(path.join(scripts, 'code-review-core.cjs'));
    const limit = withFlowDependencies({ './code-review-core.cjs': { ...real, roundLookup: () => ({ state: 'limit', reason: 'portions' }) } },
      stubbed => stubbed.portionStatus(f.input(), f.options));
    assert.equal(limit.reason, 'portions');
    const delta = withFlowDependencies({ './code-review-core.cjs': { ...real, roundLookup: () => ({ state: 'ready', deltaBase: earlier }) } },
      stubbed => stubbed.portionStatus(f.input(), f.options));
    const full = flow.portionStatus(f.input(), f.options);
    assert.equal(delta.since, earlier);
    assert.ok(delta.weight < full.weight);
  } finally { f.cleanup(); }
});
