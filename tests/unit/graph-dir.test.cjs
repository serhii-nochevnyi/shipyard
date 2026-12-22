'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const gd = require('../../plugins/delivery-pipeline/scripts/graph-dir.cjs');
const { resolveGraphDir, projectWorktree } = gd;

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeGraph(root, tickets, extra = {}) {
  const dir = path.join(root, '.planning', 'graph');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tickets.json'), JSON.stringify({ ...extra, tickets }));
  return dir;
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-graph-dir-')));
  const main = path.join(root, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'config', 'user.name', 'Graph Dir Test');
  git(main, 'config', 'user.email', 'graph-dir@example.test');
  fs.writeFileSync(path.join(main, 'README.md'), 'root\n');
  git(main, 'add', '.');
  git(main, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  const mainGraph = writeGraph(main, {
    'T-01-01': { branch: 'ticket/T-01-01-old', epic: 'epic/01-old' },
    'T-01-02': { branch: 'feat/hygiene-ticket', epic: 'feat/old-epic' },
  }, { epics: { 1: { branch: 'epic/01-old' } } });
  const worktree = (name, branch, ...extra) => {
    const dir = path.join(root, name);
    git(main, 'worktree', 'add', '-q', ...extra, ...(branch ? ['-b', branch] : []), dir);
    return dir;
  };
  return { root, main, mainGraph, worktree };
}

function withCwd(dir, run) {
  const saved = process.env.SHIPYARD_GRAPH_DIR;
  const original = process.cwd();
  delete process.env.SHIPYARD_GRAPH_DIR;
  process.chdir(dir);
  try { return run(); } finally {
    process.chdir(original);
    if (saved !== undefined) process.env.SHIPYARD_GRAPH_DIR = saved;
  }
}

const ownTickets = { 'T-02-01': { branch: 'ticket/T-02-01-new', epic: 'epic/02-new' } };

suite('graph-dir — linked project worktree');

test('a linked project worktree resolves its own untracked graph, from the worktree argument and from cwd', () => {
  const f = fixture();
  try {
    const project = f.worktree('project', 'project/next');
    const graphDir = writeGraph(project, ownTickets);
    withCwd(os.tmpdir(), () => {
      assert.deepEqual(resolveGraphDir([], project), { dir: graphDir, how: 'project-worktree' });
    });
    withCwd(project, () => {
      assert.deepEqual(resolveGraphDir([], null), { dir: graphDir, how: 'project-worktree' });
    });
    assert.equal(projectWorktree(graphDir, { graphDir }).worktree, project);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('Codex review contexts accept a project-worktree graph and still refuse a ticket-worktree copy', () => {
  const { assertGraph } = require('../../plugins/delivery-pipeline/scripts/codex-code-review-context.cjs');
  const { assertAggregateGraph } = require('../../plugins/delivery-pipeline/scripts/codex-arch-review-context.cjs');
  const f = fixture();
  try {
    const project = f.worktree('project', 'project/next');
    const graphDir = writeGraph(project, ownTickets);
    const reviewer = f.worktree('review', 'epic/02-new');
    assert.equal(assertGraph(graphDir, {}, reviewer), project);
    assert.equal(assertAggregateGraph(graphDir, {}, reviewer), undefined);
    const ticket = f.worktree('ticket', 'ticket/T-02-01-new');
    const copy = writeGraph(ticket, ownTickets);
    assert.throws(() => assertGraph(copy, {}, ticket), (error) => error.code === 'GRAPH_NOT_CANONICAL');
    assert.throws(() => assertAggregateGraph(copy, {}, ticket), (error) => error.code === 'GRAPH_NOT_CANONICAL');
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('the main checkout keeps its own graph', () => {
  const f = fixture();
  try {
    f.worktree('project', 'project/next');
    withCwd(os.tmpdir(), () => {
      assert.deepEqual(resolveGraphDir([], f.main), { dir: f.mainGraph, how: 'worktree-repo' });
    });
    assert.equal(projectWorktree(f.mainGraph, { graphDir: f.mainGraph }), null);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('ticket, epic and graph-named branches with an untracked copy resolve to the main checkout', () => {
  const f = fixture();
  try {
    const cases = [
      f.worktree('ticket', 'ticket/T-02-01-new'),
      f.worktree('epic', 'epic/02-new'),
      f.worktree('row-branch', 'feat/hygiene-ticket'),
      f.worktree('row-epic', 'feat/old-epic'),
    ];
    for (const dir of cases) {
      const copy = writeGraph(dir, ownTickets);
      withCwd(os.tmpdir(), () => {
        assert.deepEqual(resolveGraphDir([], dir), { dir: f.mainGraph, how: 'worktree-repo' }, dir);
      });
      assert.equal(projectWorktree(copy, { graphDir: copy }), null, dir);
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a branch named by the local graph alone is a delivery worktree', () => {
  const f = fixture();
  try {
    const dir = f.worktree('local-row', 'feat/new-ticket');
    const copy = writeGraph(dir, { 'T-02-01': { branch: 'feat/new-ticket' } });
    assert.equal(projectWorktree(copy, { graphDir: copy }), null);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a detached linked worktree is never a project worktree', () => {
  const f = fixture();
  try {
    const dir = f.worktree('detached', null, '--detach');
    const copy = writeGraph(dir, ownTickets);
    withCwd(os.tmpdir(), () => {
      assert.deepEqual(resolveGraphDir([], dir), { dir: f.mainGraph, how: 'worktree-repo' });
    });
    assert.equal(projectWorktree(copy, { graphDir: copy }), null);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a graph whose tickets the main checkout already holds is a copy, not a project graph', () => {
  const f = fixture();
  try {
    const dir = f.worktree('copy', 'project/copy');
    const copy = writeGraph(dir, { 'T-01-01': { branch: 'ticket/T-01-01-old' } });
    withCwd(os.tmpdir(), () => {
      assert.deepEqual(resolveGraphDir([], dir), { dir: f.mainGraph, how: 'worktree-repo' });
    });
    assert.equal(projectWorktree(copy, { graphDir: copy }), null);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a graph tracked in a linked worktree keeps main-first resolution, on a ticket or a project branch', () => {
  const f = fixture();
  try {
    for (const [name, branch] of [['tracked-ticket', 'ticket/T-02-01-new'], ['tracked-project', 'project/tracked']]) {
      const dir = f.worktree(name, branch);
      writeGraph(dir, ownTickets);
      git(dir, 'add', '.planning/graph/tickets.json');
      git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'tracked graph');
      withCwd(os.tmpdir(), () => {
        assert.deepEqual(resolveGraphDir([], dir), { dir: f.mainGraph, how: 'worktree-repo' }, name);
      });
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a graph-less project worktree with its own untracked .planning reports none, not the main graph', () => {
  const f = fixture();
  try {
    const dir = f.worktree('graphless', 'project/graphless');
    fs.mkdirSync(path.join(dir, '.planning', 'investigations'), { recursive: true });
    withCwd(os.tmpdir(), () => {
      assert.deepEqual(resolveGraphDir([], dir), { dir: path.join(dir, '.planning', 'graph'), how: 'none' });
    });
    const bare = f.worktree('bare', 'project/bare');
    withCwd(os.tmpdir(), () => {
      assert.deepEqual(resolveGraphDir([], bare), { dir: f.mainGraph, how: 'worktree-repo' });
    });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a ticket worktree of a project-worktree graph resolves main by default and the named graph explicitly', () => {
  const f = fixture();
  try {
    const project = f.worktree('project', 'project/next');
    const graphDir = writeGraph(project, ownTickets);
    const ticket = f.worktree('ticket', 'ticket/T-02-01-new');
    withCwd(os.tmpdir(), () => {
      assert.deepEqual(resolveGraphDir([], ticket), { dir: f.mainGraph, how: 'worktree-repo' });
      process.env.SHIPYARD_GRAPH_DIR = graphDir;
      try {
        assert.deepEqual(resolveGraphDir([], ticket), { dir: graphDir, how: 'env' });
      } finally { delete process.env.SHIPYARD_GRAPH_DIR; }
    });
    assert.equal(projectWorktree(graphDir, { graphDir, requester: ticket }).worktree, project);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a requester from another repository does not extend acceptance to a project worktree graph', () => {
  const f = fixture();
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-graph-dir-other-')));
  try {
    git(other, 'init', '-q', '-b', 'main');
    const project = f.worktree('project', 'project/next');
    const graphDir = writeGraph(project, ownTickets);
    assert.equal(projectWorktree(graphDir, { graphDir, requester: other }), null);
    assert.equal(projectWorktree(graphDir, { graphDir, requester: path.join(other, 'missing') }), null);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('an unreadable local or main graph refuses the project-worktree status', () => {
  const f = fixture();
  try {
    const project = f.worktree('project', 'project/next');
    const graphDir = path.join(project, '.planning', 'graph');
    fs.mkdirSync(graphDir, { recursive: true });
    fs.writeFileSync(path.join(graphDir, 'tickets.json'), '{not json');
    assert.equal(projectWorktree(graphDir, { graphDir }), null);
    writeGraph(project, ownTickets);
    fs.writeFileSync(path.join(f.mainGraph, 'tickets.json'), '[]');
    assert.equal(projectWorktree(graphDir, { graphDir }), null);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

suite('graph-dir — scope extensions');

const extDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-scope-ext-'));
const extFile = (dir, body) => fs.writeFileSync(path.join(dir, 'scope-extensions.json'), typeof body === 'string' ? body : JSON.stringify(body));
const SCHEMA = 'shipyard.scope-extensions.v1';

test('declaredFiles returns the row files, then the recorded extension without duplicates', () => {
  const dir = extDir();
  assert.deepStrictEqual(gd.declaredFiles({ files: ['a.js'] }, 'T-1', dir), ['a.js']);
  assert.deepStrictEqual(gd.declaredFiles(undefined, 'T-1', dir), []);
  assert.deepStrictEqual(gd.declaredFiles({}, 'T-1', dir), []);
  extFile(dir, { schema: SCHEMA, tickets: { 'T-1': { files: ['a.js', 'b.js'] } } });
  assert.deepStrictEqual(gd.declaredFiles({ files: ['a.js'] }, 'T-1', dir), ['a.js', 'b.js']);
  assert.deepStrictEqual(gd.declaredFiles({ files: ['a.js'] }, 'T-2', dir), ['a.js']);
  assert.deepStrictEqual(gd.declaredFiles({ files: ['a.js'] }, 'T-1', null), ['a.js']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readScopeExtensions is empty when absent and throws naming the file otherwise', () => {
  const dir = extDir();
  assert.deepStrictEqual(gd.readScopeExtensions(dir), {});
  const cases = [
    'not json',
    { schema: 'x', tickets: {} },
    { schema: SCHEMA, tickets: { 'T-1': { files: 'a.js' } } },
    { schema: SCHEMA, tickets: { 'T-1': { files: ['a', 'b', 'c', 'd'] } } },
    { schema: SCHEMA, tickets: { 'T-1': { files: ['src/*.js'] } } },
  ];
  for (const c of cases) {
    extFile(dir, c);
    assert.throws(() => gd.readScopeExtensions(dir), /scope-extensions\.json/);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('protectedPath and ciOrLockPath classify by name', () => {
  for (const p of ['.planning/x', '.shipyard/x', '.github/workflows/ci.yml', 'package-lock.json', 'web/yarn.lock']) {
    assert.ok(gd.protectedPath(p), p);
  }
  for (const p of ['src/lock.json', 'docs/.github-notes.md']) assert.ok(!gd.protectedPath(p), p);
  assert.ok(gd.ciOrLockPath('.github/workflows/ci.yml'));
  assert.ok(gd.ciOrLockPath('web/yarn.lock'));
  assert.ok(!gd.ciOrLockPath('.planning/x'));
});

test('extensionEligibility returns each refusal and the sorted union when clean', () => {
  const tickets = {
    'T-1': { files: ['src/a.js'] },
    'T-2': { files: ['src/b/**'] },
    'T-3': { files: ['docs/**'] },
    'T-4': { files: ['other/**'], repo: 'o/other' },
  };
  const status = (id) => (id === 'T-3' ? 'merged' : 'pending');
  const declaredOf = (id) => tickets[id].files;
  const run = (paths, existing = []) => gd.extensionEligibility({ ticket: 'T-1', paths, tickets, status, existing, declaredOf });
  for (const p of ['src/*.js', 'src/dir/', '../x', 'a\\b']) {
    assert.strictEqual(run([p]).refused[0].reason, 'not_exact', p);
  }
  assert.strictEqual(run(['.github/x.yml']).refused[0].reason, 'protected');
  const owned = run(['src/b/x.js']).refused[0];
  assert.strictEqual(owned.reason, 'owned_by_unfinished_ticket');
  assert.strictEqual(owned.detail, 'T-2');
  assert.ok(run(['docs/n.md']).ok);
  assert.ok(run(['other/x.js']).ok);
  const limit = run(['d.js'], ['a.js', 'b.js', 'c.js']);
  assert.ok(!limit.ok);
  assert.ok(limit.refused.some((r) => r.reason === 'extension_limit'));
  const ok = run(['z.js', 'm.js']);
  assert.ok(ok.ok);
  assert.deepStrictEqual(ok.files, ['m.js', 'z.js']);
});

test('addScopeExtension writes, merges, and refuses a fourth file leaving the file untouched', () => {
  const dir = extDir();
  assert.deepStrictEqual(gd.addScopeExtension(dir, 'T-1', ['a.js']), ['a.js']);
  assert.deepStrictEqual(gd.addScopeExtension(dir, 'T-1', ['b.js', 'c.js']), ['a.js', 'b.js', 'c.js']);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'scope-extensions.json'), 'utf8'));
  assert.deepStrictEqual(doc, { schema: SCHEMA, tickets: { 'T-1': { files: ['a.js', 'b.js', 'c.js'] } } });
  const before = fs.readFileSync(path.join(dir, 'scope-extensions.json'), 'utf8');
  assert.throws(() => gd.addScopeExtension(dir, 'T-1', ['d.js']));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'scope-extensions.json'), 'utf8'), before);
  fs.rmSync(dir, { recursive: true, force: true });
});

done();

test('addScopeExtension rechecks ownership under the lock against the latest record', () => {
  const dir = extDir();
  const tickets = { 'T-1': { files: ['src/a.js'] }, 'T-2': { files: ['src/b.js'] } };
  const guard = { tickets, status: () => 'pending' };
  assert.deepStrictEqual(gd.addScopeExtension(dir, 'T-1', ['tests/h.js'], guard), ['tests/h.js']);
  const before = fs.readFileSync(path.join(dir, 'scope-extensions.json'), 'utf8');
  assert.throws(() => gd.addScopeExtension(dir, 'T-2', ['tests/h.js'], guard), (e) => {
    assert.strictEqual(e.refused[0].reason, 'owned_by_unfinished_ticket');
    assert.strictEqual(e.refused[0].detail, 'T-1');
    return true;
  });
  assert.strictEqual(fs.readFileSync(path.join(dir, 'scope-extensions.json'), 'utf8'), before);
  fs.rmSync(dir, { recursive: true, force: true });
});
