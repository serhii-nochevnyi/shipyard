'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCOPE = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'scope-gate.cjs');
const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

function fixture(extraFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-scope-ext-'));
  const graph = path.join(dir, 'proj', '.planning', 'graph');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(graph, { recursive: true });
  const tickets = {
    'T-01-01': { phase: '1', branch: 'work', files: ['src/a.js'] },
    'T-01-02': { phase: '1', branch: 'other', files: ['src/b/**'] },
    'T-01-03': { phase: '1', branch: 'third', files: ['docs/**'] },
  };
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets }));
  fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({ tickets: { 'T-01-03': { status: 'merged' } } }));
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'user.email', 't@e']);
  git(repo, ['config', 'user.name', 'T']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['checkout', '-qb', 'work']);
  for (const f of ['src/a.js', ...extraFiles]) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), 'c\n');
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'work']);
  return { graph, repo };
}

const gate = (f, ticket, extend) => spawnSync(process.execPath,
  [SCOPE, ...(extend ? ['extend'] : []), ticket, '--worktree', f.repo, '--base', 'main', '--graph', f.graph, '--json'],
  { encoding: 'utf8' });
const recordFile = (f) => path.join(f.graph, 'scope-extensions.json');

test('eligible outside paths are recorded and the next plain gate passes', () => {
  const f = fixture(['tests/a.test.js', 'docs/note.md']);
  const before = fs.readFileSync(path.join(f.graph, 'tickets.json'));
  const r = gate(f, 'T-01-01', true);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.extended.slice().sort(), ['docs/note.md', 'tests/a.test.js']);
  const rec = JSON.parse(fs.readFileSync(recordFile(f), 'utf8'));
  assert.deepEqual(rec.tickets['T-01-01'].files, ['docs/note.md', 'tests/a.test.js']);
  const again = gate(f, 'T-01-01', false);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).outside, []);
  assert.deepEqual(fs.readFileSync(path.join(f.graph, 'tickets.json')), before);
});

test('a path owned by an unfinished ticket is refused and nothing is written', () => {
  const f = fixture(['src/b/x.js']);
  const r = gate(f, 'T-01-01', true);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /src\/b\/x\.js/);
  assert.match(r.stdout, /T-01-02/);
  assert.ok(!fs.existsSync(recordFile(f)));
});

test('a protected path is refused', () => {
  const f = fixture(['.github/workflows/x.yml']);
  const r = gate(f, 'T-01-01', true);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /protected/);
  assert.ok(!fs.existsSync(recordFile(f)));
});

test('four extra files exceed the limit and nothing is written', () => {
  const f = fixture(['t/1.js', 't/2.js', 't/3.js', 't/4.js']);
  const r = gate(f, 'T-01-01', true);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /extension_limit/);
  assert.ok(!fs.existsSync(recordFile(f)));
});

test('the call is all or nothing', () => {
  const f = fixture(['src/b/x.js', '.github/y.yml', 'tests/ok.js']);
  const r = gate(f, 'T-01-01', true);
  assert.equal(r.status, 1);
  assert.ok(!fs.existsSync(recordFile(f)));
});

test('no outside path needs no extension', () => {
  const f = fixture([]);
  const r = gate(f, 'T-01-01', true);
  assert.equal(r.status, 0);
  assert.ok(!fs.existsSync(recordFile(f)));
});

test('the extension is per ticket', () => {
  const f = fixture(['tests/a.test.js']);
  assert.equal(gate(f, 'T-01-01', true).status, 0);
  const other = gate(f, 'T-01-02', false);
  assert.equal(other.status, 1);
});

test('a corrupt record fails extend and the plain gate closed, naming the file', () => {
  const f = fixture(['tests/a.test.js']);
  fs.writeFileSync(recordFile(f), 'not json');
  for (const extend of [true, false]) {
    const r = gate(f, 'T-01-01', extend);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /scope-extensions\.json/);
  }
});

test('a recorded exact file does not grant a subtree', () => {
  const f = fixture(['tests/helper.js']);
  assert.equal(gate(f, 'T-01-01', true).status, 0);
  git(f.repo, ['rm', '-q', 'tests/helper.js']);
  fs.mkdirSync(path.join(f.repo, 'tests/helper.js'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, 'tests/helper.js/a.js'), 'c\n');
  git(f.repo, ['add', '.']);
  git(f.repo, ['commit', '-qm', 'subtree']);
  const r = gate(f, 'T-01-01', false);
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(r.stdout).outside, ['tests/helper.js/a.js']);
});
