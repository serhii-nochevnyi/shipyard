'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { aggregatePr } = require('../../plugins/delivery-pipeline/scripts/deliver-dispatch.cjs');

function fixture(t, { local = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-base-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  for (const key of ['SHIPYARD_EPIC_BINDING', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => { if (saved !== undefined) process.env[key] = saved; });
  }
  const checkout = path.join(root, 'checkout');
  const upstream = path.join(root, 'upstream.git');
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', checkout]);
  for (const [key, value] of [['user.name', 'Shipyard Unit Tests'], ['user.email', 'unit-tests@shipyard.invalid'],
    ['commit.gpgsign', 'false']]) git('config', key, value);
  const graphDir = path.join(checkout, '.planning', 'graph');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(checkout, '.planning', 'config.json'), JSON.stringify({ git: { base_branch: 'main' } }));
  fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({
    tickets: { 'T-01-01': { phase: '1', title: 'a', branch: 'ticket/a', epic: 'epic/a', depends_on: [], files: ['a.txt'] } },
    epics: { 1: { branch: 'epic/a', base: 'main', repos: [null] } },
  }));
  git('add', '.planning');
  git('commit', '-qm', 'seed planning sources');
  const reported = git('rev-parse', 'HEAD');
  const commit = (parent, message) => git('commit-tree', reported + '^{tree}', ...(parent ? ['-p', parent] : []), '-m', message);
  const head = commit(reported, 'ticket work');
  git('branch', 'epic/a', head);
  git('remote', 'add', 'origin', 'git@github.com:acme/demo.git');
  execFileSync('git', ['clone', '-q', '--bare', checkout, upstream]);
  const tip = execFileSync('git', ['-C', upstream, '-c', 'user.name=Upstream', '-c', 'user.email=up@shipyard.invalid',
    'commit-tree', reported + '^{tree}', '-p', reported, '-m', 'base moved'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', upstream, 'update-ref', 'refs/heads/main', tip]);
  if (local) git('fetch', '-q', '--no-tags', upstream, 'refs/heads/main');
  const world = { tips: { main: tip, 'epic/a': head }, pull: null, baseSha: reported, baseRef: 'main',
    calls: [], onReady() {}, onPull() {} };
  const repo = { full_name: 'acme/demo' };
  const live = () => ({ number: 7, state: 'open', draft: world.pull.draft, merged_at: null, merge_commit_sha: null,
    title: world.pull.title, body: world.pull.body, html_url: 'https://github.com/acme/demo/pull/7',
    head: { ref: 'epic/a', sha: head, repo }, base: { ref: world.baseRef, sha: world.baseSha, repo } });
  const run = (file, args, cwd, env) => {
    const line = args.join(' ');
    if (file === 'git' && args[0] === 'ls-remote') return `${world.tips[args.at(-1).slice('refs/heads/'.length)]}\t${args.at(-1)}\n`;
    if (file === 'git' && args[0] === 'fetch') return git('fetch', '-q', '--no-tags', upstream, args.at(-1));
    if (file !== 'gh') return execFileSync(file, args, { cwd, env, encoding: 'utf8' });
    world.calls.push(line);
    if (args[0] === 'pr' && args[1] === 'create') {
      const flag = name => args[args.indexOf(name) + 1];
      world.pull = { draft: true, title: flag('--title'), body: fs.readFileSync(flag('--body-file'), 'utf8') };
      return '';
    }
    if (args[0] === 'pr' && args[1] === 'ready') {
      world.pull.draft = args.includes('--undo');
      if (!world.pull.draft) world.onReady();
      return '';
    }
    if (line.includes('/compare/')) return JSON.stringify({ ahead_by: 1, base_commit: { sha: world.tips.main } });
    if (line.startsWith('api --method GET')) return JSON.stringify(world.pull ? [live()] : []);
    if (line === 'api repos/acme/demo/pulls/7') { const pr = live(); world.onPull(); return JSON.stringify(pr); }
    if (args[0] === 'repo') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
    throw new Error('unexpected gh call: ' + line);
  };
  const reviewed = [];
  const options = { cwd: checkout, run, env: {},
    aggregateReview(args) { reviewed.push(args.live.baseRefOid); return true; },
    pdfReviewOwed: () => ({ state: 'done' }) };
  const create = () => aggregatePr(['create', 'epic/a', 'main', '--graph', graphDir, '--phase', '1'], options);
  const ready = () => aggregatePr(['ready', 'epic/a', '--graph', graphDir, '--phase', '1', '--pr', '7', '--head', head], options);
  return { world, create, ready, reviewed, tip, reported, unrelated: commit(null, 'unrelated history') };
}

const refused = { code: 'PR_UNVERIFIED' };

test('a reported base behind the remote tip does not refuse create or ready', async t => {
  const f = fixture(t);
  assert.equal((await f.create()).pr, 7);
  const result = await f.ready();
  assert.equal(result.state, 'ready');
  assert.equal(f.world.pull.draft, false);
  assert.deepEqual(f.reviewed, [f.tip]);
});

test('a tip absent from the checkout is fetched before the trailing base is judged', async t => {
  const f = fixture(t, { local: false });
  f.world.pull = { draft: true, title: 'epic: a integration', body: '' };
  assert.equal((await f.ready()).state, 'ready');
  assert.deepEqual(f.reviewed, [f.tip]);
});

test('a reported base outside the tip history refuses create and ready', async t => {
  const f = fixture(t);
  f.world.baseSha = f.unrelated;
  await assert.rejects(f.create, refused);
  await assert.rejects(f.ready, refused);
  assert.equal(f.world.pull.draft, true);
});

test('a reported base that leaves the tip history after ready returns the PR to draft', async t => {
  const f = fixture(t);
  await f.create();
  f.world.onReady = () => { f.world.baseSha = f.unrelated; };
  await assert.rejects(f.ready, { code: 'EFFECT_HELD' });
  assert.equal(f.world.pull.draft, true);
});

test('a wrong base branch still refuses a trailing base', async t => {
  const f = fixture(t);
  await f.create();
  f.world.baseRef = 'develop';
  await assert.rejects(f.ready, refused);
  assert.equal(f.world.pull.draft, true);
});

test('a tip that moves between the reference reads still refuses', async t => {
  const f = fixture(t);
  await f.create();
  f.world.onPull = () => { f.world.tips.main = f.unrelated; };
  await assert.rejects(f.ready, { code: 'REF_UNVERIFIED' });
  assert.equal(f.world.pull.draft, true);
});
