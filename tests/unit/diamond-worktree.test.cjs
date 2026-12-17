'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPTS = path.join(ROOT, 'plugins', 'delivery-pipeline', 'scripts');
const WORKTREE = path.join(SCRIPTS, 'ticket-worktree.sh');
const SCOPE_GATE = path.join(SCRIPTS, 'scope-gate.cjs');
const EPIC = 'epic/90-diamond';
const B = (n) => `ticket/T-90-0${n}-t`;

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-diamond-wt-'));
process.on('exit', () => fs.rmSync(workspace, { recursive: true, force: true }));
const gitconfig = path.join(workspace, 'gitconfig');
fs.writeFileSync(gitconfig, '[user]\n\tname = Diamond Test\n\temail = diamond@example.test\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
for (const key of Object.keys(process.env)) {
  if (/^(?:SHIPYARD_|GSD_|GIT_)/.test(key)) delete process.env[key];
}
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const commitAll = (dir, msg) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', msg); };

const TICKETS = {
  'T-90-01': { title: 'Diamond fixture ticket 1', type: 'implementation', phase: '90', repo: null, branch: B(1), depends_on: [], epic: EPIC, files: ['a.txt', 'shared.txt'] },
  'T-90-02': { title: 'Diamond fixture ticket 2', type: 'implementation', phase: '90', branch: B(2), depends_on: [], epic: EPIC, files: ['b.txt'] },
  'T-90-03': { title: 'Diamond fixture ticket 3', type: 'implementation', phase: '90', branch: B(3), depends_on: ['T-90-01', 'T-90-02'], primary_parent: 'T-90-01', epic: EPIC, files: ['c.txt'] },
};

let sequence = 0;
function project({ conflict = false, carrier = false } = {}) {
  const dir = path.join(workspace, `p${++sequence}`);
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const clone = path.join(dir, 'clone');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '--bare', origin);
  git(dir, 'init', '-q', seed);
  write(seed, 'shared.txt', 'one\n');
  commitAll(seed, 'root');
  git(seed, 'checkout', '-qb', EPIC);
  if (carrier) {
    write(seed, 'epic.txt', 'epic\n');
    commitAll(seed, 'epic moves');
    git(seed, 'checkout', '-qb', B(2), 'main');
    write(seed, 'b.txt', 'b\n');
    commitAll(seed, 'T-90-02 on its own branch');
  } else {
    write(seed, 'b.txt', 'b\n');
    if (conflict) write(seed, 'shared.txt', 'epic\n');
    commitAll(seed, 'T-90-02 lands');
  }
  git(seed, 'checkout', '-qb', B(1), 'main');
  write(seed, 'a.txt', 'a\n');
  if (conflict) write(seed, 'shared.txt', 'primary\n');
  commitAll(seed, 'T-90-01');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main', EPIC, B(1), ...(carrier ? [B(2)] : []));
  git(dir, 'clone', '-q', origin, clone);
  const graph = path.join(clone, '.planning', 'graph');
  fs.mkdirSync(graph, { recursive: true });
  fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ epics: { 90: { branch: EPIC } }, tickets: TICKETS }));
  if (carrier) {
    fs.writeFileSync(path.join(graph, 'delivery-state.json'), JSON.stringify({
      'T-90-03': { status: 'pending', base: B(1), base_merge: EPIC, cascade_merge: [B(2), 'feature/not-a-ticket'] },
    }));
  }
  fs.appendFileSync(path.join(clone, '.git', 'info', 'exclude'), '.planning/\n');
  return { dir, seed, clone, graph, origin, wtRoot: path.join(dir, 'wt') };
}

function create(p, ticket, branch, base, ...options) {
  return spawnSync('bash', [WORKTREE, 'create', ticket, branch, base, ...options], {
    cwd: p.clone, encoding: 'utf8', env: { ...process.env, ...p.env, SHIPYARD_WORKTREE_ROOT: p.wtRoot },
  });
}

function publishStack(p, rows, { diamond = false } = {}) {
  const { digest } = require(path.join(SCRIPTS, 'wait-events.cjs'));
  const graph = JSON.parse(fs.readFileSync(path.join(p.graph, 'tickets.json')));
  graph.tickets['T-90-01'].pr_base = EPIC;
  graph.tickets['T-90-02'].pr_base = EPIC;
  Object.assign(graph.tickets['T-90-03'], { ...(!diamond && { depends_on: ['T-90-01'] }), pr_base: B(1) });
  write(p.graph, 'tickets.json', JSON.stringify(graph));
  const state = JSON.stringify(rows);
  const front = JSON.stringify({ actionable: {}, waiting: {} });
  const projection = { tickets: Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, {
    status: row.status, pr: row.pr ?? null, head: row.head_sha ?? null,
  }])) };
  write(p.graph, 'delivery-state.json', state);
  write(p.graph, 'delivery-front.json', front);
  write(p.graph, 'delivery-state-meta.json', JSON.stringify({ schema_version: 1, generation: 1,
    observation_generation: 1, observation_projection: projection,
    binding: { schema_version: 1, state_digest: digest(state), front_digest: digest(front),
      observation_digest: digest(projection), observation_generation: 1 },
  }));
}

const STACK_REPO = 'acme/diamond';

function useLocalTransport(p) {
  const ssh = path.join(p.dir, 'offline-ssh');
  fs.writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$DIAMOND_TEST_ORIGIN"\n', { mode: 0o755 });
  git(p.clone, 'remote', 'set-url', 'origin', `git@github.com:${STACK_REPO}.git`);
  p.env = { GIT_SSH: ssh, GIT_SSH_VARIANT: 'ssh', DIAMOND_TEST_ORIGIN: p.origin };
}

function stackPr(n, branch, head, base) {
  return { branch: B(n), status: 'pr-open', matched_by: branch === B(n) ? 'head' : 'recorded',
    pr: n, pr_branch: branch, head_sha: head, pr_base: base, base,
    pr_binding: { ticket: `T-90-0${n}`, repo: STACK_REPO, number: n, branch } };
}

function scopeGate(p, wt, ticket, base) {
  return spawnSync(process.execPath, [SCOPE_GATE, ticket, '--worktree', wt, '--base', base, '--graph', p.graph, '--json'], {
    cwd: p.dir, encoding: 'utf8',
  });
}

function finalize(p, wt, ticket, baseRef, inherited) {
  const { finalizeDeliveryCommit } = require(path.join(SCRIPTS, 'delivery-commit-finalizer.cjs'));
  const previous = process.cwd();
  process.chdir(p.dir);
  try {
    finalizeDeliveryCommit({
      ticket, worktree: wt, expectedBranch: TICKETS[ticket].branch,
      expectedBase: git(wt, 'rev-parse', `${baseRef}^{commit}`), expectedHead: git(wt, 'rev-parse', 'HEAD'),
      expectedSigner: 'D1A40D00000000000000000000000000DEADBEEF', files_modified: TICKETS[ticket].files,
      ticketTitle: 'Diamond child work', ticketType: 'implementation',
      inherited,
    });
    return null;
  } catch (error) {
    return error.message;
  } finally {
    process.chdir(previous);
  }
}

suite('ticket-worktree.sh create — a diamond child is cut with every parent in its tree');

let diamond;
test('create prints only the path; the tree holds a.txt and b.txt and origin/<epic> is an ancestor', () => {
  diamond = project();
  const r = create(diamond, 'T-90-03', B(3), B(1));
  assert.equal(r.status, 0, r.stderr);
  const wt = r.stdout.trim();
  assert.equal(r.stdout, `${wt}\n`);
  assert.ok(fs.existsSync(path.join(wt, 'a.txt')));
  assert.ok(fs.existsSync(path.join(wt, 'b.txt')));
  assert.equal(spawnSync('git', ['-C', wt, 'merge-base', '--is-ancestor', `origin/${EPIC}`, 'HEAD']).status, 0);
  assert.equal(git(wt, 'log', '-1', '--format=%s'), `Merge ${EPIC} into ${B(3)}`);
  assert.match(r.stderr, /base-merged epic\/90-diamond \([0-9a-f]{7}\) — non-primary parents T-90-02 are in this tree/);
  diamond.wt = wt;
});

test('a conflicting epic merge exits 13 naming shared.txt and leaves no worktree or branch', () => {
  const p = project({ conflict: true });
  const r = create(p, 'T-90-03', B(3), B(1));
  assert.equal(r.status, 13, r.stderr);
  assert.match(r.stderr, /shared\.txt/);
  assert.match(r.stderr, /T-90-02/);
  assert.equal(r.stdout, '');
  assert.ok(!fs.existsSync(path.join(p.wtRoot, 'T-90-03')));
  assert.equal(spawnSync('git', ['-C', p.clone, 'show-ref', '--verify', '--quiet', `refs/heads/${B(3)}`]).status, 1);
});

test('a non-diamond ticket is cut without a merge', () => {
  const p = project();
  const r = create(p, 'T-90-01', 'ticket/T-90-01-fresh', EPIC);
  assert.equal(r.status, 0, r.stderr);
  const wt = r.stdout.trim();
  assert.equal(git(wt, 'rev-parse', 'HEAD'), git(p.clone, 'rev-parse', `origin/${EPIC}`));
  assert.ok(!/base-merged/.test(r.stderr));
});

test('a cascaded child also merges the live branch carrying its non-primary parent', () => {
  const p = project({ carrier: true });
  const r = create(p, 'T-90-03', B(3), B(1));
  assert.equal(r.status, 0, r.stderr);
  const wt = r.stdout.trim();
  assert.ok(fs.existsSync(path.join(wt, 'b.txt')), 'the carrier branch content is in the tree');
  assert.ok(fs.existsSync(path.join(wt, 'epic.txt')), 'the epic is in the tree');
  assert.equal(spawnSync('git', ['-C', wt, 'merge-base', '--is-ancestor', `origin/${B(2)}`, 'HEAD']).status, 0);
  assert.match(r.stderr, /cascade-merged ticket\/T-90-02-t \([0-9a-f]{7}\)/);
  assert.ok(!/not-a-ticket/.test(r.stderr), 'a listed branch outside the stack is ignored');
  write(wt, 'c.txt', 'c\n');
  commitAll(wt, 'child work');
  const gate = scopeGate(p, wt, 'T-90-03', B(1));
  assert.equal(gate.status, 0, gate.stderr + gate.stdout);
  const out = JSON.parse(gate.stdout);
  assert.deepEqual(out.outside, [], 'b.txt and epic.txt are not the child\'s changes');
  assert.deepEqual(out.cascade, [`origin/${B(2)}`]);
  git(wt, 'reset', '-q', '--soft', 'HEAD~1');
  const message = finalize(p, wt, 'T-90-03', `origin/${B(1)}`);
  assert.ok(!/out-of-scope|diamond scope base/.test(String(message || '')), String(message));
});

test('ordinary create fetches a verified open stack carrier and cuts from its landing', () => {
  const p = project({ carrier: true });
  const old = git(p.clone, 'rev-parse', `origin/${B(2)}`);
  git(p.seed, 'checkout', '-q', B(2));
  git(p.seed, 'merge', '-q', '--no-ff', '-m', 'land the primary parent in its carrier', B(1));
  const landing = git(p.seed, 'rev-parse', 'HEAD');
  write(p.seed, 'carrier.txt', 'follow-up\n');
  commitAll(p.seed, 'advance carrier');
  const head = git(p.seed, 'rev-parse', 'HEAD');
  git(p.seed, 'push', '-q', 'origin', B(2));
  useLocalTransport(p);
  const rows = {
    'T-90-01': { ...stackPr(1, B(1), git(p.seed, 'rev-parse', B(1)), B(2)),
      status: 'merged', merged_into: B(2), merge_sha: git(p.seed, 'rev-parse', EPIC) },
    'T-90-02': stackPr(2, B(2), head, EPIC),
    'T-90-03': { branch: B(3), status: 'pending', base: B(2) },
  };
  assert.notEqual(old, head);
  publishStack(p, rows);
  const refused = create(p, 'T-90-03', B(3), B(1));
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /does not contain the primary parent's landing commit/);
  assert.ok(!fs.existsSync(p.wtRoot));
  rows['T-90-01'].merge_sha = landing;
  publishStack(p, rows);
  const result = create(p, 'T-90-03', B(3), B(1));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(result.stdout.trim(), 'rev-parse', 'HEAD'), head);
  assert.ok(fs.existsSync(path.join(result.stdout.trim(), 'a.txt')));
});

test('ordinary create refreshes the renamed parent and refuses a remote head newer than the committed proof', () => {
  const p = project();
  const renamed = 'ticket/T-90-01-renamed';
  const ref = `refs/remotes/origin/${renamed}`;
  const old = git(p.clone, 'rev-parse', `origin/${B(1)}`);
  git(p.clone, 'update-ref', ref, old);
  git(p.seed, 'checkout', '-qb', renamed);
  write(p.seed, 'renamed.txt', 'parent progress\n');
  commitAll(p.seed, 'advance renamed parent');
  const observed = git(p.seed, 'rev-parse', 'HEAD');
  git(p.seed, 'push', '-q', 'origin', renamed);
  useLocalTransport(p);
  const rows = {
    'T-90-01': stackPr(1, renamed, old, EPIC),
    'T-90-03': { branch: B(3), status: 'pending', base: renamed },
  };
  publishStack(p, rows);
  const refused = create(p, 'T-90-03', B(3), B(1));
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /fetched base differs from the committed base proof/);
  assert.ok(!fs.existsSync(p.wtRoot));
  assert.equal(git(p.clone, 'rev-parse', ref), observed);
  rows['T-90-01'].head_sha = observed;
  publishStack(p, rows);
  git(p.clone, 'update-ref', ref, old);
  const result = create(p, 'T-90-03', B(3), B(1));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(result.stdout.trim(), 'rev-parse', 'HEAD'), observed);
  assert.equal(git(p.clone, 'rev-parse', ref), observed);
  assert.equal(git(p.clone, 'rev-parse', `origin/${B(1)}`), old);
});

for (const variant of ['exact', 'missing', 'uncommitted', 'foreign', 'other phase', 'ambiguous', 'moved']) {
  test(`ordinary create verifies a renamed non-primary parent (${variant})`, () => {
    const p = project({ carrier: true });
    const branch = 'ticket/T-90-02-renamed';
    git(p.seed, 'branch', '-m', B(2), branch);
    git(p.seed, 'push', '-q', 'origin', branch, ':' + B(2));
    const head = git(p.seed, 'rev-parse', branch);
    useLocalTransport(p);
    const rows = {
      'T-90-01': { branch: B(1), status: 'branched' },
      'T-90-02': stackPr(2, branch, head, EPIC),
      'T-90-03': { branch: B(3), status: 'pending', base: B(1), base_merge: EPIC, cascade_merge: [branch] },
    };
    if (variant === 'missing') delete rows['T-90-02'].pr_binding;
    if (variant === 'foreign') rows['T-90-02'].pr_binding.repo = 'acme/foreign';
    if (variant === 'ambiguous') {
      const graph = JSON.parse(fs.readFileSync(path.join(p.graph, 'tickets.json'), 'utf8'));
      graph.tickets['T-90-04'] = { ...TICKETS['T-90-02'], branch: B(4) };
      write(p.graph, 'tickets.json', JSON.stringify(graph));
      rows['T-90-04'] = stackPr(4, branch, head, EPIC);
    }
    if (variant === 'moved') {
      git(p.seed, 'checkout', '-q', branch);
      write(p.seed, 'advance.txt', 'new carrier head\n');
      commitAll(p.seed, 'advance renamed branch');
      git(p.seed, 'push', '-q', 'origin', branch);
    }
    publishStack(p, rows, { diamond: true });
    if (variant === 'uncommitted') fs.unlinkSync(path.join(p.graph, 'delivery-state-meta.json'));
    if (variant === 'other phase') {
      const graph = JSON.parse(fs.readFileSync(path.join(p.graph, 'tickets.json'), 'utf8'));
      graph.tickets['T-90-02'].phase = '91';
      write(p.graph, 'tickets.json', JSON.stringify(graph));
    }
    const result = create(p, 'T-90-03', B(3), B(1));
    if (variant !== 'exact') {
      assert.notEqual(result.status, 0, result.stderr);
      assert.match(result.stderr, variant === 'moved' ? /differs from the committed carrier head/ : /no verified same-phase carrier/);
      assert.equal(fs.existsSync(path.join(p.wtRoot, 'T-90-03')), false);
      assert.equal(spawnSync('git', ['-C', p.clone, 'show-ref', '--verify', '--quiet', `refs/heads/${B(3)}`]).status, 1);
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const worktree = result.stdout.trim();
    assert.equal(fs.readFileSync(path.join(worktree, 'b.txt'), 'utf8'), 'b\n');
    git(worktree, 'merge-base', '--is-ancestor', head, 'HEAD');
    assert.match(result.stderr, /cascade-merged ticket\/T-90-02-renamed/);
    write(worktree, 'c.txt', 'child change\n');
    commitAll(worktree, 'child change');
    const scope = scopeGate(p, worktree, 'T-90-03', B(1));
    assert.equal(scope.status, 0, scope.stderr + scope.stdout);
    assert.deepEqual(JSON.parse(scope.stdout).cascade, [`origin/${branch}`]);

    git(p.seed, 'checkout', '-q', branch);
    write(p.seed, 'advance.txt', 'new carrier head\n');
    commitAll(p.seed, 'advance renamed branch after worktree creation');
    const advanced = git(p.seed, 'rev-parse', 'HEAD');
    git(p.seed, 'push', '-q', 'origin', branch);
    git(p.clone, 'fetch', '-q', p.origin, `refs/heads/${branch}:refs/remotes/origin/${branch}`);
    assert.equal(git(p.clone, 'rev-parse', `origin/${branch}`), advanced);
    const unchangedBoard = scopeGate(p, worktree, 'T-90-03', B(1));
    assert.equal(unchangedBoard.status, 0, unchangedBoard.stderr + unchangedBoard.stdout);
    assert.deepEqual(JSON.parse(unchangedBoard.stdout).outside, []);
    git(worktree, 'reset', '-q', '--soft', 'HEAD~1');
    const finalization = finalize(p, worktree, 'T-90-03', `origin/${B(1)}`);
    assert.ok(!/out-of-scope|diamond scope base/.test(String(finalization || '')), String(finalization));

    rows['T-90-02'].head_sha = advanced;
    publishStack(p, rows, { diamond: true });
    const advancedBoard = scopeGate(p, worktree, 'T-90-03', B(1));
    assert.equal(advancedBoard.status, 2, advancedBoard.stderr + advancedBoard.stdout);
    assert.match(advancedBoard.stderr, /worktree does not contain the committed carrier head/);
    assert.match(String(finalize(p, worktree, 'T-90-03', `origin/${B(1)}`)), /worktree does not contain the committed carrier head/);
    const preparedFinalization = finalize(p, worktree, 'T-90-03', `origin/${B(1)}`, { [branch]: head });
    assert.ok(!/out-of-scope|diamond scope base/.test(String(preparedFinalization || '')), String(preparedFinalization));
  });
}

for (const competing of [false, true]) {
  test(`bound create uses both parents in a foreign checkout (competing graph: ${competing})`, () => {
    const p = project({ carrier: true });
    const planning = JSON.parse(fs.readFileSync(path.join(p.graph, 'tickets.json')));
    planning.tickets['T-90-03'].pr_base = B(1);
    write(p.graph, 'tickets.json', JSON.stringify(planning));
    const boardPath = path.join(p.graph, 'delivery-state.json');
    const board = JSON.parse(fs.readFileSync(boardPath));
    board['T-90-01'] = { branch: B(1), status: 'pr-open' };
    board['T-90-03'].branch = B(3);
    write(p.graph, 'delivery-state.json', JSON.stringify(board));
    const foreign = path.join(p.dir, 'execution');
    git(p.dir, 'clone', '-q', p.origin, foreign);
    if (competing) {
      const wrong = path.join(foreign, '.planning', 'graph');
      fs.mkdirSync(wrong, { recursive: true });
      write(wrong, 'tickets.json', JSON.stringify({
        epics: {}, tickets: { 'T-90-03': { ...TICKETS['T-90-03'], pr_base: EPIC, depends_on: [], files: ['shared.txt'] } },
      }));
    }
    const pin = git(foreign, 'rev-parse', `origin/${B(1)}`);
    const result = create({ ...p, clone: foreign }, 'T-90-03', B(3), B(1),
      '--graph', p.graph, '--base-ref', `refs/remotes/origin/${B(1)}`, '--base-oid', pin);
    assert.equal(result.status, 0, result.stderr);
    const { worktree, proof } = JSON.parse(result.stdout);
    assert.equal(proof.ticket, 'T-90-03');
    assert.equal(proof.origin.sha, pin);
    assert.deepEqual(proof.declared.declarations, ['c.txt']);
    for (const [ref, file] of [[B(1), 'a.txt'], [B(2), 'b.txt']]) {
      assert.ok(fs.existsSync(path.join(worktree, file)));
      git(worktree, 'merge-base', '--is-ancestor', `origin/${ref}`, 'HEAD');
    }
    assert.ok(fs.existsSync(path.join(worktree, 'epic.txt')));
  });
}

test('create refuses an invalid graph, mismatched ticket or incorrect pin before setup', () => {
  const p = project();
  const baseRef = `refs/remotes/origin/${B(1)}`;
  const pin = git(p.clone, 'rev-parse', baseRef);
  write(p.seed, 'advanced.txt', 'advanced primary parent\n');
  commitAll(p.seed, 'advance the requested origin branch');
  git(p.seed, 'push', '-q', 'origin', B(1));
  const refs = git(p.clone, 'for-each-ref');
  const other = project();
  for (const options of [
    ['--base-ref', baseRef, '--base-oid', pin],
    ['--graph', path.join(p.dir, 'missing')],
    ['--graph', other.graph],
    ['--graph', p.graph, '--base-ref', baseRef, '--base-oid', git(p.clone, 'rev-parse', 'main')],
    ['--graph', p.graph, '--base-ref', 'main', '--base-oid', pin],
  ]) {
    const result = create(p, 'T-90-03', B(3), B(1), ...options);
    assert.notEqual(result.status, 0);
    assert.ok(!fs.existsSync(p.wtRoot));
  }
  assert.notEqual(create(p, 'T-90-04', B(3), B(1), '--graph', p.graph).status, 0);
  assert.notEqual(create(p, 'T-90-03', B(2), B(1), '--graph', p.graph).status, 0);
  assert.equal(git(p.clone, 'for-each-ref'), refs);
});

suite('scope-gate.cjs and the finalizer measure a diamond child against base ⊕ epic');

test('scope-gate passes on the declared c.txt and does not report b.txt', () => {
  write(diamond.wt, 'c.txt', 'c\n');
  commitAll(diamond.wt, 'child work');
  const r = scopeGate(diamond, diamond.wt, 'T-90-03', B(1));
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.outside, []);
  assert.equal(out.changed, 1);
  assert.equal(out.diamond_epic, `origin/${EPIC}`);
});

test('scope-gate fails naming d.txt when the child also adds an undeclared d.txt', () => {
  write(diamond.wt, 'd.txt', 'd\n');
  commitAll(diamond.wt, 'undeclared');
  const r = scopeGate(diamond, diamond.wt, 'T-90-03', B(1));
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.deepEqual(JSON.parse(r.stdout).outside, ['d.txt']);
});

test('the finalizer reports d.txt and not b.txt', () => {
  git(diamond.wt, 'reset', '-q', '--soft', 'HEAD~2');
  const message = finalize(diamond, diamond.wt, 'T-90-03', `origin/${B(1)}`);
  assert.ok(message, 'expected the finalizer to refuse');
  assert.match(message, /out-of-scope paths: d\.txt$/);
});

test('a conflicting diamond scope base makes both scripts refuse', () => {
  const p = project({ conflict: true });
  const wt = path.join(p.dir, 'manual');
  git(p.clone, 'worktree', 'add', '-q', '-b', B(3), wt, `origin/${B(1)}`);
  spawnSync('git', ['-C', wt, 'merge', '--no-edit', `origin/${EPIC}`]);
  write(wt, 'shared.txt', 'resolved\n');
  commitAll(wt, 'resolved by hand');
  write(wt, 'c.txt', 'c\n');
  const gate = scopeGate(p, wt, 'T-90-03', B(1));
  assert.equal(gate.status, 2, gate.stderr + gate.stdout);
  assert.match(gate.stderr, /diamond scope base: merging origin\/epic\/90-diamond into origin\/ticket\/T-90-01-t/);
  const message = finalize(p, wt, 'T-90-03', `origin/${B(1)}`);
  assert.match(String(message), /diamond scope base: merging origin\/epic\/90-diamond/);
});

done();
