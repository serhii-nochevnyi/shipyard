'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pushFixture } = require('./rc55-fixture.cjs');

const ROOT = path.resolve(__dirname, '../..');

const EPIC = 'feat/PDF-1-epic';

function epicFixture(t, { epics = { 29: { branch: EPIC, repos: [null], base: null } }, baseBranch = 'main' } = {}) {
  const f = pushFixture(t);
  f.git('checkout', '-q', 'main');
  f.write('.planning/graph/tickets.json', JSON.stringify({ epics, tickets: {} }));
  f.write('.planning/config.json', JSON.stringify(baseBranch ? { git: { base_branch: baseBranch } } : {}));
  f.commit('graph');
  f.git('push', '--no-verify', '-q', 'origin', 'main');
  f.git('checkout', '-q', '-b', EPIC);
  f.write('epic.js', 'const epic = 1;\n');
  f.commit('epic work');
  f.git('push', '--no-verify', '-q', 'origin', EPIC);
  const published = f.git('rev-parse', 'HEAD');
  delete f.env.SHIPYARD_COMMENT_BASE;
  delete f.env.SHIPYARD_SCRIPTS;
  f.env.SHIPYARD_GRAPH_DIR = path.join(f.root, '.planning/graph');
  f.env.SHIPYARD_PUBLISH_GATE = path.join(ROOT, 'plugins/delivery-pipeline/scripts/publish-gate.cjs');
  const source = path.join(ROOT, 'scripts/shipyard-pre-push-gate.sh');
  fs.writeFileSync(path.join(f.root, '.git/hooks/pre-push'),
    '#!/bin/sh\nexec bash ' + "'" + source.replace(/'/g, "'\\''") + "'" + ' "$@"\n', { mode: 0o755 });
  return { ...f, published };
}

function advanceMain(f) {
  f.git('checkout', '-q', 'main');
  f.write('lib.js', 'const lib = 1;\n// commentary that already landed on main\n');
  f.commit('main advances');
  f.git('push', '--no-verify', '-q', 'origin', 'main');
  f.git('checkout', '-q', EPIC);
}

function refresh(f, ref = 'origin/main') {
  f.git('fetch', '-q', 'origin');
  f.git('merge', '-q', '--no-edit', ref);
}

const push = (f) => f.push('push', 'origin', EPIC);

test('the fixture hook blocks a forbidden comment pushed without any refresh', (t) => {
  const f = epicFixture(t);
  f.write('epic.js', 'const epic = 2;\n// epic commentary\n');
  f.commit('epic comment');
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /epic\.js:2/);
});

test('a clean epic refresh to main passes without an open PR', (t) => {
  const f = epicFixture(t);
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('an epic refresh with the epic own commits passes', (t) => {
  const f = epicFixture(t);
  advanceMain(f);
  refresh(f);
  f.write('epic.js', 'const epic = 2;\n');
  f.commit('more epic work');
  const result = push(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('a forbidden comment in the epic own change is still blocked, inherited main lines are not', (t) => {
  const f = epicFixture(t);
  advanceMain(f);
  refresh(f);
  f.write('epic.js', 'const epic = 2;\n// epic commentary\n');
  f.commit('epic comment');
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /base=origin\/main base_source=epic-integration/);
  assert.match(result.stderr, /epic\.js:2/);
  assert.doesNotMatch(result.stderr, /lib\.js/);
});

test('a substituted base in the environment cannot widen what the epic inherits', (t) => {
  const f = epicFixture(t);
  f.git('checkout', '-q', 'main');
  f.git('checkout', '-q', '-b', 'side');
  f.write('side.js', 'const side = 1;\n// commentary on a side branch\n');
  f.commit('side');
  f.git('push', '--no-verify', '-q', 'origin', 'side');
  f.git('checkout', '-q', EPIC);
  refresh(f, 'origin/side');
  for (const key of ['SHIPYARD_COMMENT_BASE', 'COMMENT_POLICY_BASE']) f.env[key] = 'origin/side';
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /base=origin\/main base_source=epic-integration/);
  assert.match(result.stderr, /side\.js:2/);
});

test('a configured base that is not an origin branch gives no trust and keeps the remote range', (t) => {
  const f = epicFixture(t, { baseBranch: 'not-on-origin' });
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes('base=' + f.published + ' base_source=remote-oid'), result.stderr);
  assert.match(result.stderr, /lib\.js:2/);
});

test('a branch that is not a graph epic gets no integration trust', (t) => {
  const f = epicFixture(t, { epics: { 29: { branch: 'feat/PDF-1-other', repos: [null], base: null } } });
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes('base=' + f.published + ' base_source=remote-oid'), result.stderr);
  assert.match(result.stderr, /lib\.js:2/);
});

test('an epic listed only for another repository gets no integration trust', (t) => {
  const f = epicFixture(t, { epics: { 29: { branch: EPIC, repos: ['acme/other'], base: null } } });
  advanceMain(f);
  refresh(f);
  const result = push(f);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /lib\.js:2/);
});

test('the first push of a new epic resolves git.base_branch without an environment base', (t) => {
  const NEW = 'feat/PDF-2-new-epic';
  const f = epicFixture(t, { epics: { 29: { branch: EPIC, repos: [null], base: null }, 30: { branch: NEW, repos: [null], base: null } } });
  f.git('checkout', '-q', '-b', NEW, 'origin/main');
  f.write('new.js', 'const fresh = 1;\n');
  f.commit('new epic work');
  const clean = f.push('push', 'origin', NEW);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  f.write('new.js', 'const fresh = 2;\n// new epic commentary\n');
  f.commit('new epic comment');
  const blocked = f.push('push', 'origin', 'HEAD:refs/heads/feat/PDF-2-second');
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  assert.match(blocked.stderr, /new\.js:2/);
});
