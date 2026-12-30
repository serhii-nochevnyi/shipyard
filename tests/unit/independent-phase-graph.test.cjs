'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
const { createGraphRunStore } = require(path.join(scripts, 'run-store.cjs'));
const { parseFrontmatter } = require(path.join(scripts, 'frontmatter.cjs'));

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-phase-graph-')));
  const graphDir = path.join(root, '.planning', 'graph');
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  execFileSync('git', ['init', '-q', root], { env });
  const board = () => JSON.parse(fs.readFileSync(path.join(graphDir, 'tickets.json'), 'utf8'));
  const validate = () => {
    const result = spawnSync(process.execPath, [path.join(scripts, 'validate-graph.cjs')], { cwd: root, env, encoding: 'utf8' });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const publish = () => {
    const result = validate();
    assert.equal(result.status, 0, result.output);
    return board();
  };
  const store = () => createGraphRunStore(graphDir);
  const activate = (phase, { mode, membership, now } = {}) => {
    const controller = createRunController({
      storeDir: path.join(graphDir, 'runs'),
      now,
      reconcileEpic: ({ owner }) => ({
        owner_quiescent: true, local_effects_accounted: true, lease_id: owner.lease_id,
        epoch: owner.epoch, evidence: { fixture: 'No outstanding effects' },
      }),
    });
    const owner = controller.beginEpic(bindEpic({ graphDir, phase, membership }), { mode });
    return { ...owner, setMode: (next) => controller.setEpicMode(owner.binding, next) };
  };
  function plan(id, { phase = id.split('-')[1], deps = [], repo, files = [`src/${id}.js`], risk = 'low', checkpoint = false } = {}) {
    const dir = path.join(root, '.planning', 'phases', `${phase}-fixture`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id.slice(2)}-PLAN.md`), [
      '---', `phase: "${phase}"`, `title: "${id} fixture"`, `depends_on: ${JSON.stringify(deps)}`,
      `files_modified: ${JSON.stringify(files)}`, 'requirements: [REQ-213]',
      'delivery:', `  ticket: ${id}`, `  risk: ${risk}`, `  human_checkpoint: ${checkpoint}`,
      ...(repo ? [`  repo: ${repo}`] : []), '---', '', '## Goal', '', `Deliver ${id}.`, '',
      '## Acceptance criteria', '', `- REQ-213: ${id} is delivered.`, '',
    ].join('\n'));
  }
  const yamlTickets = () => {
    const yaml = fs.readFileSync(path.join(graphDir, 'tickets.yaml'), 'utf8');
    const parsed = parseFrontmatter(`---\n${yaml}---\n`);
    assert.deepEqual(parsed.errors, []);
    return parsed.data.tickets;
  };
  return { root, env, graphDir, board, validate, publish, store, activate, plan, yamlTickets };
}

function projectionApi() {
  return require(path.join(scripts, 'phase-dependencies.cjs'));
}

test('foreign-only cycles disappear before graph derivation, including edges between repositories', (t) => {
  const f = fixture(t);
  f.plan('T-01-01');
  f.plan('T-02-01', { repo: 'example/api' });
  f.plan('T-03-01');
  f.publish();
  f.activate(1);
  f.activate(2);
  f.plan('T-01-01', { deps: ['t-2-1', '03-01'] });
  f.plan('T-02-01', { repo: 'example/api', deps: ['T-01-01'] });
  f.plan('T-03-01', { deps: ['T-01-01'] });
  const { tickets } = f.publish();
  assert.deepEqual(Object.keys(tickets), ['T-01-01', 'T-02-01', 'T-03-01']);
  const root = tickets['T-01-01'];
  assert.deepEqual(root.declared_depends_on, ['T-02-01', 'T-03-01']);
  assert.deepEqual(root.depends_on, []);
  assert.deepEqual(root.cross_repo_deps, []);
  assert.deepEqual(root.cross_phase_deps, []);
  assert.equal(root.wave, 1);
  assert.equal(root.primary_parent, null);
  assert.equal(root.pr_base, root.epic);
  assert.equal(tickets['T-02-01'].wave, 1);
  assert.deepEqual(tickets['T-03-01'].depends_on, ['T-01-01']);
  assert.equal(tickets['T-03-01'].wave, 2);
  const yaml = f.yamlTickets()['T-01-01'];
  assert.deepEqual(yaml.declared_depends_on, root.declared_depends_on);
  assert.deepEqual(yaml.depends_on, root.depends_on);
  assert.equal(yaml.dependency_mode, 'independent');
  assert.equal(yaml.wave, 1);
});

test('a foreign unknown ID refuses before projection and a same-phase cycle remains invalid', (t) => {
  const f = fixture(t);
  f.plan('T-01-01');
  f.plan('T-01-02');
  const baseline = f.publish();
  f.activate(1);
  f.plan('T-01-01', { deps: ['9-1'] });
  let result = f.validate();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /T-01-01: depends_on T-09-01 does not exist/);
  assert.deepEqual(f.board(), baseline);
  f.plan('T-01-01', { deps: ['T-01-02'] });
  f.plan('T-01-02', { deps: ['T-01-01'] });
  result = f.validate();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /dependency cycle involving: T-01-01, T-01-02/);
  assert.deepEqual(f.board(), baseline);
});

test('only approved members change mode and stale snapshots rebuild from declared edges on rollback', (t) => {
  const f = fixture(t);
  const parent = 'T-10-01';
  const member = 'T-02-01';
  const other = 'T-02-02';
  f.plan(parent);
  f.plan(member, { deps: [parent] });
  f.plan(other, { deps: [parent] });
  const legacy = f.publish().tickets;
  const historical = structuredClone(legacy);
  for (const row of Object.values(historical)) {
    delete row.declared_depends_on;
    delete row.dependency_mode;
    delete row.dependency_epoch;
  }
  const { projectPhaseDependencies, readIndependentEpics, assertPhaseDependencyAdmission } = projectionApi();
  const epic = f.activate(2, { membership: [member], mode: 'draining' });
  assert.throws(() => assertPhaseDependencyAdmission(f.graphDir, member, legacy), { code: 'PHASE_DEPENDENCY_TRANSITION' });
  epic.setMode('active');
  assert.throws(() => assertPhaseDependencyAdmission(f.graphDir, member, legacy), { code: 'PHASE_DEPENDENCY_MODE_MISMATCH' });
  const independent = f.publish().tickets;
  assert.doesNotThrow(() => assertPhaseDependencyAdmission(f.graphDir, member, independent));
  assert.doesNotThrow(() => assertPhaseDependencyAdmission(f.graphDir, other, independent));
  assert.deepEqual(Object.keys(independent), [member, parent, other]);
  assert.deepEqual(independent[member].depends_on, []);
  assert.deepEqual(independent[other].depends_on, [parent]);
  const rebuilt = projectPhaseDependencies(historical, readIndependentEpics(f.graphDir));
  assert.deepEqual(rebuilt.errors, []);
  assert.deepEqual(rebuilt.order, [member, parent, other]);
  assert.deepEqual(rebuilt.tickets[member].declared_depends_on, [parent]);
  assert.deepEqual(rebuilt.tickets[member].depends_on, []);
  assert.deepEqual(historical[member].depends_on, [parent]);
  epic.setMode('rollback');
  assert.throws(() => assertPhaseDependencyAdmission(f.graphDir, member, independent), { code: 'PHASE_DEPENDENCY_TRANSITION' });
  assert.deepEqual(projectPhaseDependencies(independent, readIndependentEpics(f.graphDir)).order, [parent, member, other]);
  const restored = f.publish().tickets;
  assert.deepEqual(restored, legacy);
  assert.throws(() => assertPhaseDependencyAdmission(f.graphDir, member, restored), { code: 'PHASE_DEPENDENCY_TRANSITION' });
  epic.setMode('legacy');
  assert.throws(() => assertPhaseDependencyAdmission(f.graphDir, member, independent), { code: 'PHASE_DEPENDENCY_MODE_MISMATCH' });
  assert.doesNotThrow(() => assertPhaseDependencyAdmission(f.graphDir, member, restored));
});

for (const activePhase of [2, 10]) {
  test(`cross-phase overlap is advisory with phase ${activePhase} active and retains the legacy policy before activation`, (t) => {
    const f = fixture(t);
    f.plan('T-02-01');
    f.plan('T-10-01');
    f.plan('T-03-01', { repo: 'example/api', files: ['src/shared/hot.js'] });
    f.publish();
    f.plan('T-02-01', { files: ['src/shared/*.js'] });
    f.plan('T-10-01', { files: ['src/shared/hot.js'] });
    const blocked = f.validate();
    assert.equal(blocked.status, 1, blocked.output);
    assert.match(blocked.output, /contested path.*T-02-01, T-10-01/);
    const config = path.join(f.root, '.planning', 'config.json');
    fs.writeFileSync(config,
      JSON.stringify({ delivery_pipeline: { cross_phase_contention: 'merge-on-land' } }));
    const ordered = f.validate();
    assert.equal(ordered.status, 0, ordered.output);
    assert.match(ordered.output, /phase 02 lands first/);
    f.activate(activePhase);
    const advisory = f.validate();
    assert.equal(advisory.status, 0, advisory.output);
    assert.match(advisory.output, /independent cross-phase overlap.*src\/shared\/hot\.js.*T-02-01.*T-10-01/);
    assert.match(advisory.output, /later merger refreshes.*conflicts.*combined head/);
    assert.doesNotMatch(advisory.output, /lands first|stays blocked|independent cross-phase overlap.*T-03-01/);
    const { tickets } = f.board();
    assert.deepEqual(tickets['T-02-01'].depends_on, []);
    assert.deepEqual(tickets['T-10-01'].depends_on, []);
    assert.equal(tickets['T-02-01'].wave, 1);
    assert.equal(tickets['T-10-01'].wave, 1);
    fs.unlinkSync(config);
    const defaultPolicy = f.validate();
    assert.equal(defaultPolicy.status, 0, defaultPolicy.output);
    assert.match(defaultPolicy.output, /independent cross-phase overlap.*T-02-01.*T-10-01/);
  });
}

test('an independent overlap cannot hide same-phase file contention', (t) => {
  const f = fixture(t);
  f.plan('T-02-01');
  f.plan('T-02-02');
  f.plan('T-10-01');
  const baseline = f.publish();
  f.activate(2);
  for (const id of ['T-02-01', 'T-02-02', 'T-10-01']) f.plan(id, { files: ['src/shared/hot.js'] });
  const result = f.validate();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /contested path "src\/shared\/hot\.js" — T-02-01, T-02-02 are dependency-unordered/);
  assert.match(result.output, /independent cross-phase overlap.*T-02-01.*T-10-01/);
  assert.deepEqual(f.board(), baseline);
});

test('active projection survives an expired lease, while admission requires the current published owner epoch', (t) => {
  const f = fixture(t);
  const id = 'T-02-01';
  f.plan(id, { deps: ['T-01-01'] });
  f.plan('T-01-01');
  f.publish();
  const former = f.activate(2, { now: () => 1 });
  const prior = f.publish().tickets;
  assert.deepEqual(prior[id].depends_on, []);
  const { assertPhaseDependencyAdmission } = projectionApi();
  assert.throws(() => assertPhaseDependencyAdmission(f.graphDir, id, prior), { code: 'PHASE_DEPENDENCY_OWNER_REQUIRED' });
  const current = f.activate(2);
  assert.equal(current.owner.epoch, former.owner.epoch + 1);
  assert.throws(() => assertPhaseDependencyAdmission(f.graphDir, id, prior), { code: 'PHASE_DEPENDENCY_MODE_MISMATCH' });
  const published = f.publish().tickets;
  assert.doesNotThrow(() => assertPhaseDependencyAdmission(f.graphDir, id, published));
  const invalid = f.store().read();
  Object.values(invalid.epics)[0].owner = null;
  fs.writeFileSync(path.join(f.graphDir, 'runs', 'runs.json'), JSON.stringify(invalid));
  const refused = f.validate();
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, /INVALID_STORE.*epic owner is unknown/);
  assert.deepEqual(f.board().tickets, published);
});

test('same-phase diamonds, stacking, and review checkpoints remain in the projected graph', (t) => {
  const f = fixture(t);
  f.plan('T-01-01');
  f.plan('T-01-02', { deps: ['T-01-01'] });
  f.plan('T-02-01', { files: ['src/shared.js'], risk: 'high', checkpoint: 'review' });
  f.plan('T-02-02', { deps: ['T-02-01'] });
  f.plan('T-02-03', { deps: ['T-02-01', 'T-01-02'] });
  f.plan('T-02-04', { files: ['src/shared.js'], deps: ['T-02-02', 'T-02-03'] });
  const legacy = f.publish().tickets;
  assert.equal(legacy['T-02-04'].primary_parent, 'T-02-03');
  f.activate(2);
  f.plan('T-02-04', { files: ['src/shared.js'], deps: ['T-02-02', 'T-02-03', 'T-01-01'] });
  const result = f.validate();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /T-02-04: 2 same-phase parents.*cascade bases on T-02-02/);
  const { tickets } = f.board();
  assert.equal(tickets['T-02-01'].checkpoint, 'review');
  assert.equal(tickets['T-02-02'].pr_base, tickets['T-02-01'].branch);
  assert.deepEqual(tickets['T-02-04'].depends_on, ['T-02-02', 'T-02-03']);
  assert.equal(tickets['T-02-04'].wave, 3);
  assert.equal(tickets['T-02-04'].primary_parent, 'T-02-02');
  assert.equal(tickets['T-02-04'].pr_base, tickets['T-02-02'].branch);
  f.plan('T-02-01', { files: ['src/shared.js'], risk: 'high' });
  const refused = f.validate();
  assert.equal(refused.status, 1, refused.output);
  assert.match(refused.output, /T-02-01: risk is high but delivery.human_checkpoint/);
});

test('same-phase cross-repository dependencies still require observed merge evidence', (t) => {
  const f = fixture(t);
  const foreign = 'T-02-01';
  const child = 'T-02-02';
  const repo = 'example/api';
  const checkout = path.join(f.root, 'api');
  execFileSync('git', ['init', '-q', checkout], { env: f.env });
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/example/api.git'], { env: f.env });
  f.plan(foreign, { repo });
  f.plan(child, { deps: [foreign] });
  fs.writeFileSync(path.join(f.root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false, repos: { [repo]: checkout } },
  }));
  f.publish();
  f.activate(2);
  const result = f.validate();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /T-02-02: dependency on T-02-01 crosses a repository boundary.*waits for the parent's PR to MERGE/);
  const { tickets } = f.board();
  assert.deepEqual(tickets[child].cross_repo_deps, [foreign]);
  assert.deepEqual(f.yamlTickets()[child].cross_repo_deps, [foreign]);
  assert.equal(tickets[child].primary_parent, null);
  assert.equal(tickets[child].pr_base, tickets[child].epic);

  fs.writeFileSync(path.join(f.root, 'gh'), [
    '#!/bin/sh', 'case "$*" in',
    '  "pr list --repo example/api "*) printf "%s\\n" "$T55_FIXTURE_PRS" ;;',
    '  "pr list"*) echo "[]" ;;',
    '  "repo view"*) echo main ;;',
    '  "api "*"/branches "*) printf "main\\n%s\\n" "$T55_FIXTURE_BRANCH" ;;',
    '  "api "*"/compare/"*) echo 1 ;;',
    '  *) exit 1 ;;',
    'esac', '',
  ].join('\n'), { mode: 0o755 });
  const pr = {
    number: 42, state: 'MERGED', headRefName: tickets[foreign].branch, baseRefName: tickets[foreign].epic,
    title: `${foreign}: fixture`, mergeCommit: { oid: 'a'.repeat(40) }, mergedAt: '2026-01-01T00:00:00Z',
  };
  const sync = (prs) => {
    const env = { ...f.env, PATH: f.root + path.delimiter + f.env.PATH,
      T55_FIXTURE_PRS: JSON.stringify(prs), T55_FIXTURE_BRANCH: pr.headRefName };
    const run = spawnSync(process.execPath, [path.join(scripts, 'state-sync.cjs'), '--full'],
      { cwd: f.root, encoding: 'utf8', env });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr + run.stdout);
    return JSON.parse(fs.readFileSync(path.join(f.graphDir, 'delivery-state.json'), 'utf8'));
  };
  const waiting = sync([]);
  assert.equal(waiting[child].ready, false);
  assert.match(waiting[child].blocked_reasons[foreign], /cross-repo parent.*must be MERGED/);
  const landed = sync([pr]);
  assert.equal(landed[foreign].status, 'merged');
  assert.equal(landed[child].ready, true);
  assert.equal(landed[child].base, tickets[child].epic);
});
