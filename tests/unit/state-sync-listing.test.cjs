'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { spawnSync } = require('child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { needsHuman } = require('../../plugins/delivery-pipeline/scripts/front.cjs');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'plugins', 'delivery-pipeline', 'scripts', 'state-sync.cjs');
const GSD_SYNC = path.join(path.dirname(SCRIPT), 'gsd-sync.cjs');
const TICKET = 'T-43-01';
const BRANCH = `ticket/${TICKET}-demo`;
const EPIC = 'epic/43-demo';
const MERGE_SHA = 'a'.repeat(40);
const LEDGER_SCHEMA = 'shipyard.pr-ledger.v1';

function pr(number, state, headRefName = BRANCH, baseRefName = EPIC) {
  return {
    number,
    state,
    isDraft: false,
    headRefName,
    headRefOid: 'b'.repeat(40),
    baseRefName,
    author: { login: 'pr-author' },
    mergedAt: state === 'MERGED' ? '2026-09-01T00:00:00Z' : null,
    createdAt: '2026-09-01T00:00:00Z',
    url: `https://example.test/pull/${number}`,
    title: `${TICKET}: demo`,
    reviewDecision: null,
    body: '',
    mergeStateStatus: 'CLEAN',
    mergeCommit: state === 'MERGED' ? { oid: MERGE_SHA } : null,
  };
}

const GH_STUB = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const fixture = JSON.parse(fs.readFileSync(process.env.STATE_SYNC_GH_FIXTURE, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STATE_SYNC_GH_CALLS, JSON.stringify(args) + '\\n');
const value = (flag) => { const i = args.indexOf(flag); return i < 0 ? null : args[i + 1]; };
const emit = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
if (args[0] === 'pr' && args[1] === 'list') {
  const head = value('--head');
  if (head && Object.prototype.hasOwnProperty.call(fixture.headRaw || {}, head)) emit(fixture.headRaw[head]);
  else if (head) emit((fixture.head || {})[head] || []);
  else if (value('--state') === 'all') emit(fixture.all || []);
  else if (value('--state') === 'open' && (value('--json') || '').includes('reviewDecision')) emit(fixture.review || fixture.open || []);
  else if (value('--state') === 'open' && Object.prototype.hasOwnProperty.call(fixture, 'openRaw')) emit(fixture.openRaw);
  else if (value('--state') === 'open') emit(fixture.open || []);
  else { process.stderr.write('unexpected PR list state\\n'); process.exit(2); }
} else if (args[0] === 'pr' && args[1] === 'view') {
  emit((fixture.view || {})[args[2]] || null);
} else if (args[0] === 'pr' && args[1] === 'checks') {
  if ((fixture.checksFail || []).includes(args[2])) { process.stderr.write('HTTP 502\\n'); process.exit(1); }
  emit((fixture.checks || {})[args[2]] || []);
} else if (args[0] === 'api') {
  const endpoint = args[1] || '';
  if (endpoint.endsWith('/branches')) emit((fixture.branches || []).join('\\n') + '\\n');
  else if (endpoint.includes('/compare/')) {
    const key = endpoint.split('/compare/')[1];
    if (key === fixture.failComparison) { process.stderr.write('HTTP 502\\n'); process.exit(1); }
    emit(String((fixture.comparisons || {})[key] ?? 0) + '\\n');
  } else if (/\\/pulls\\/\\d+\\/reviews$/.test(endpoint)) {
    const number = Number(endpoint.match(/\\/pulls\\/(\\d+)\\/reviews$/)[1]);
    if (Object.prototype.hasOwnProperty.call(fixture.pullReviewsRaw || {}, number)) emit(fixture.pullReviewsRaw[number]);
    else emit((fixture.pullReviews || {})[number] || []);
  } else { process.stderr.write('unexpected api request: ' + endpoint + '\\n'); process.exit(2); }
} else if (args[0] === 'repo' && args[1] === 'view') {
  if ((value('--json') || '').includes('owner,name')) emit({ owner: { login: 'acme' }, name: 'demo' });
  else emit((fixture.defaultBranch || 'main') + '\\n');
} else {
  process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n');
  process.exit(2);
}
`;

function ticket(overrides = {}) {
  return { phase: '43', branch: BRANCH, title: 'demo', epic: EPIC, depends_on: [], risk: 'low', ...overrides };
}

function priorMergedRow(number = 301, epicState = 'MERGED', epicLanded = true) {
  return {
    branch: BRANCH,
    pr: number,
    recorded_pr: number,
    status: 'merged',
    merged_into: EPIC,
    merge_sha: MERGE_SHA,
    epic_pr: { number: 399, branch: EPIC, state: epicState, base: 'main', landed: epicLanded },
    reapable: true,
    since: '2026-09-01T00:00:00Z',
    url: `https://example.test/pull/${number}`,
  };
}

function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-state-sync-listing-'));
  const graphDir = path.join(root, '.planning', 'graph');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' },
    delivery_pipeline: { integration_mode: 'epic-stacked', gsd_sync: options.gsdSync ?? false, pr_fetch_limit: options.limit || 10 },
    pipeline: options.pipeline || {},
  }));
  fs.writeFileSync(path.join(graphDir, 'tickets.json'), JSON.stringify({
    epics: { '43': { branch: EPIC, base: 'main', repos: [null] } },
    tickets: options.tickets || { [TICKET]: ticket(options.ticket) },
  }));
  if (options.previousState) {
    fs.writeFileSync(path.join(graphDir, 'delivery-state.json'), JSON.stringify(options.previousState));
  }
  if (options.ledger) {
    fs.writeFileSync(path.join(graphDir, 'pr-ledger.json'), JSON.stringify({ schema: LEDGER_SCHEMA, entries: {
      [TICKET]: { number: options.ledger, head: BRANCH, repo: null, created_at: '2026-09-01T00:00:00Z' },
    } }));
  }
  const responseFile = path.join(root, 'gh-fixture.json');
  const callsFile = path.join(root, 'gh-calls.jsonl');
  fs.writeFileSync(responseFile, JSON.stringify({
    open: [], all: [], head: {}, view: {}, pullReviews: {}, branches: ['main', EPIC, BRANCH],
    comparisons: { [`main...${EPIC}`]: 0 },
    ...options.responses,
  }));
  fs.writeFileSync(path.join(bin, 'gh'), GH_STUB, { mode: 0o755 });
  return { root, graphDir, bin, responseFile, callsFile };
}

function run(f, args = [], extraEnv = {}, script = SCRIPT) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:SHIPYARD_|GSD_|CLAUDE_|CODEX_|GH_|GITHUB_)/.test(key)
        || key === 'NODE_OPTIONS' || key === 'NODE_PATH') delete env[key];
  }
  env.HOME = path.join(f.root, 'home');
  env.PATH = f.bin + path.delimiter + env.PATH;
  env.STATE_SYNC_GH_FIXTURE = f.responseFile;
  env.STATE_SYNC_GH_CALLS = f.callsFile;
  fs.mkdirSync(env.HOME, { recursive: true });
  return spawnSync(process.execPath, [script, ...args], {
    cwd: f.root, env: {...env,...extraEnv}, encoding: 'utf8', timeout: 20000,
  });
}

function calls(f) {
  if (!fs.existsSync(f.callsFile)) return [];
  return fs.readFileSync(f.callsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function state(f) {
  return JSON.parse(fs.readFileSync(path.join(f.graphDir, 'delivery-state.json'), 'utf8'));
}

function metadata(f) {
  return JSON.parse(fs.readFileSync(path.join(f.graphDir, 'delivery-state-meta.json'), 'utf8'));
}

function isTicketLookup(args) {
  const headIndex = args.indexOf('--head');
  return args[0] === 'pr' && ((args[1] === 'view' && args[2] !== '399')
    || (args[1] === 'list' && headIndex !== -1 && args[headIndex + 1] === BRANCH));
}

suite('state-sync — open PR listing and immutable landed-ticket cache');

test('skips per-ticket GitHub lookups for a ledgered merge into a landed epic', () => {
  const previous = priorMergedRow(301);
  const f = fixture({
    ledger: 301,
    previousState: { [TICKET]: previous },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(f).filter(isTicketLookup).length, 0);
  assert.match(result.stdout, /listed_open=0.*looked_up=0.*skipped_landed=1/);
  assert.deepEqual(state(f)[TICKET], previous);
});

test('run from a linked worktree it rebuilds the main checkout board, not a copy beside the worktree', () => {
  const f = fixture({ ledger: 301, previousState: { [TICKET]: priorMergedRow(301) } });
  const git = (...args) => spawnSync('git', args, { cwd: f.root, encoding: 'utf8' });
  const linked = path.join(f.root, '..', `${path.basename(f.root)}-linked`);
  try {
    git('init', '-q'); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'n');
    fs.writeFileSync(path.join(f.root, '.gitignore'), '.planning/graph/*\n!.planning/graph/tickets.json\nbin/\ngh-*\nhome/\n');
    git('add', '.'); git('commit', '-q', '--no-gpg-sign', '-m', 'seed');
    assert.equal(git('worktree', 'add', '-q', '-b', 'ticket/x', linked).status, 0);
    fs.rmSync(path.join(f.graphDir, 'delivery-state-meta.json'), { force: true });
    const result = run({ ...f, root: linked });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(path.join(f.graphDir, 'delivery-state-meta.json')), 'the main checkout board was rebuilt');
    assert.deepEqual(fs.readdirSync(path.join(linked, '.planning', 'graph')).sort(), ['tickets.json']);
  } finally {
    git('worktree', 'remove', '--force', linked);
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

function planningDigests(root) {
  const planning = path.join(root, '.planning');
  const digests = {};
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else digests[path.relative(planning, file)] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  }
  visit(planning);
  return digests;
}

test('explicit linked graph binds the board, tracker, ledger and both GSD invocations', () => {
  const renamed = 'ticket/T-43-01-renamed';
  const child = 'T-43-02';
  const children = {
    [TICKET]: ticket({ branch: renamed, pr_base: EPIC }),
    [child]: ticket({ branch: 'ticket/T-43-02-child', primary_parent: TICKET, pr_base: renamed,
      depends_on: [TICKET], jira: 'DEMO-2' }),
  };
  const f = fixture({ ledger: 301, tickets: children, gsdSync: true, pipeline: { jira_todo_statuses: 'To Do' } });
  const linked = path.join(path.dirname(f.root), `${path.basename(f.root)}-linked`);
  const competing = { ...f, root: linked, graphDir: path.join(linked, '.planning', 'graph') };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: f.root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  function installPlanning(root, label) {
    const planning = path.join(root, '.planning');
    const phase = path.join(planning, 'phases', '43-identity');
    fs.mkdirSync(phase, { recursive: true });
    fs.writeFileSync(path.join(planning, 'PROJECT.md'), `# Project\n\n## Core Value\n${label}\n`);
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n### Phase 43: Identity\n');
    for (const [index, id] of [TICKET, child].entries()) {
      const plan = String(index + 1).padStart(2, '0');
      fs.writeFileSync(path.join(phase, `43-${plan}-PLAN.md`), [
        '---', 'phase: 43', `plan: ${plan}`, `title: ${label} ${id}`, 'delivery:', `  ticket: ${id}`, '---', '',
      ].join('\n'));
    }
    return phase;
  }
  try {
    git('init', '-q');
    git('-c', 'user.name=State Sync Test', '-c', 'user.email=state-sync@example.test',
      'commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'seed');
    git('worktree', 'add', '-q', '-b', 'competing', linked);
    git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
    const head = git('rev-parse', 'HEAD');
    git('update-ref', `refs/remotes/origin/${BRANCH}`, head);
    const open = { ...pr(301, 'OPEN'), headRefOid: head };
    const merged = pr(301, 'MERGED');
    const responses = (row) => fs.writeFileSync(f.responseFile, JSON.stringify({
      open: row.state === 'OPEN' ? [row] : [], view: { 301: row }, branches: ['main', EPIC, BRANCH],
    }));
    responses(open);
    const phase = installPlanning(f.root, 'Selected project');
    installPlanning(linked, 'Competing project');
    fs.mkdirSync(competing.graphDir, { recursive: true });
    fs.copyFileSync(path.join(f.graphDir, 'tickets.json'), path.join(competing.graphDir, 'tickets.json'));
    fs.writeFileSync(path.join(competing.graphDir, 'delivery-state.json'), JSON.stringify({
      [TICKET]: { ...priorMergedRow(999), branch: renamed }, [child]: { status: 'pending' },
    }));
    fs.writeFileSync(path.join(competing.graphDir, 'pr-ledger.json'), JSON.stringify({
      schema: LEDGER_SCHEMA, entries: { [TICKET]: { number: 999, head: BRANCH, repo: null } },
    }));
    fs.writeFileSync(path.join(competing.graphDir, 'tracker.json'), '{}');
    const alias = path.join(linked, 'selected-graph');
    fs.symlinkSync(f.graphDir, alias, 'dir');
    const env = { SHIPYARD_GRAPH_DIR: competing.graphDir };
    const direct = (args) => run(competing, args, env, GSD_SYNC);
    const sync = (args) => run(competing, args, env);
    const seeded = direct(['--json']);
    assert.equal(seeded.status, 0, seeded.stderr || seeded.stdout);
    const competitorBefore = planningDigests(linked);

    for (const bad of [['--graph'], ['--graph', ''], ['--graph', '-x'], ['--graph', '--full'],
      ['--graph', alias, '--graph', competing.graphDir], ['--graph', path.join(linked, 'missing')],
      ['--graph', path.join(linked, 'missing'), '--help']]) {
      const selectedBefore = planningDigests(f.root);
      const previousCalls = calls(f).length;
      assert.notEqual(sync(bad).status, 0, JSON.stringify(bad));
      assert.notEqual(direct(bad).status, 0, JSON.stringify(bad));
      assert.deepEqual(planningDigests(f.root), selectedBefore);
      assert.deepEqual(planningDigests(linked), competitorBefore);
      assert.equal(calls(f).length, previousCalls, 'invalid graph must refuse before probing GitHub');
    }

    const resolveChild = (...args) => spawnSync(process.execPath, [path.join(path.dirname(SCRIPT), 'ticket-base.cjs'),
      'resolve', '--graph-dir', f.graphDir, '--ticket', child, '--requested-base', renamed, ...args],
    { cwd: linked, encoding: 'utf8' });
    for (let generation = 1; generation <= 2; generation++) {
      const result = sync(['--graph', alias]);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const board = state(f);
      assert.equal(board[TICKET].pr, 301);
      assert.equal(board[TICKET].pr_branch, BRANCH);
      assert.equal(board[TICKET].status, 'pr-open');
      assert.equal(board[child].base, BRANCH);
      assert.equal(metadata(f).generation, generation);
      assert.equal(metadata(f).observation_projection.tickets[TICKET].pr, 301);
      assert.equal(metadata(f).binding.state_digest, planningDigests(f.root)['graph/delivery-state.json']);
      assert.equal(metadata(f).binding.front_digest, planningDigests(f.root)['graph/delivery-front.json']);
      const resolved = resolveChild();
      assert.equal(resolved.status, 0, resolved.stderr);
      assert.equal(resolved.stdout.trim(), BRANCH);
      const strict = resolveChild('--strict');
      assert.equal(strict.status, 0, strict.stderr);
      assert.equal(JSON.parse(strict.stdout).oid, head);
      assert.match(fs.readFileSync(path.join(f.root, '.planning', 'STATE.md'), 'utf8'), /Selected project/);
      assert.match(fs.readFileSync(path.join(phase, '43-01-SUMMARY.md'), 'utf8'), /301/);
      assert.ok(fs.existsSync(path.join(phase, '43-identity-VERIFICATION.md')));
      assert.deepEqual(planningDigests(linked), competitorBefore);
      const front = JSON.parse(fs.readFileSync(path.join(f.graphDir, 'delivery-front.json')));
      if (generation === 1) {
        assert.ok(!front.actionable.execute.includes(child), 'the selected tracker observation is required');
        const { observe } = require('../../plugins/delivery-pipeline/scripts/tracker-record.cjs');
        observe(f.graphDir, { ticket: child, jiraKey: 'DEMO-2', status: 'To Do', assigneeProvided: true, assignee: 'none' });
      } else {
        assert.ok(front.actionable.execute.includes(child), 'the selected tracker observation was read');
      }
    }
    const publishedBoard = fs.readFileSync(path.join(f.graphDir, 'delivery-state.json'));
    fs.appendFileSync(path.join(f.graphDir, 'delivery-state.json'), '\n');
    const tampered = resolveChild('--strict');
    assert.notEqual(tampered.status, 0);
    assert.match(tampered.stderr, /committed delivery-board snapshot/);
    fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), publishedBoard);
    fs.unlinkSync(path.join(f.graphDir, 'pr-ledger.json'));
    responses(merged);
    for (let attempt = 0; attempt < 2; attempt++) {
      const landed = sync(['--graph', alias]);
      assert.equal(landed.status, 0, landed.stderr || landed.stdout);
      assert.equal(state(f)[TICKET].pr, 301);
      assert.equal(state(f)[TICKET].pr_branch, BRANCH);
      assert.equal(state(f)[TICKET].merged_into, EPIC);
      assert.equal(state(f)[TICKET].merge_sha, MERGE_SHA);
      assert.equal(state(f)[child].base, EPIC);
      assert.equal(resolveChild().stdout.trim(), EPIC);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.graphDir, 'pr-ledger.json'))).entries[TICKET].number, 301);
    fs.unlinkSync(path.join(phase, '43-identity-VERIFICATION.md'));
    const projected = direct(['--graph', alias, '--phase', '43', '--json']);
    assert.equal(projected.status, 0, projected.stderr || projected.stdout);
    assert.ok(fs.existsSync(path.join(phase, '43-identity-VERIFICATION.md')));
    const check = direct(['--graph', alias, '--check', '--json']);
    assert.equal(check.status, 0, check.stderr || check.stdout);
    responses(pr(307, 'OPEN', renamed));
    const newWork = sync(['--graph', alias]);
    assert.equal(newWork.status, 0, newWork.stderr || newWork.stdout);
    assert.equal(state(f)[TICKET].pr, 307);
    assert.equal(state(f)[TICKET].pr_branch, undefined);
    assert.equal(state(f)[child].base, renamed);
    assert.equal(state(f)[TICKET].reapable, false);
    assert.deepEqual(planningDigests(linked), competitorBefore);
  } finally {
    fs.rmSync(linked, { recursive: true, force: true });
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('revalidates and records a prior landed PR after a plan rename changes its canonical branch', () => {
  const renamedBranch = 'ticket/T-43-01-renamed-plan-title';
  const previous = priorMergedRow(301);
  const merged = { ...pr(301, 'MERGED', BRANCH, EPIC), mergeCommit: { oid: MERGE_SHA } };
  const f = fixture({
    ticket: { branch: renamedBranch },
    previousState: { [TICKET]: previous },
    responses: { view: { 301: merged } },
  });

  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '301'));
  assert.equal(state(f)[TICKET].status, 'merged');
  assert.equal(state(f)[TICKET].branch, renamedBranch);
  assert.equal(state(f)[TICKET].pr_branch, BRANCH);
  assert.equal(state(f)[TICKET].recorded_pr, 301);
  assert.equal(state(f)[TICKET].merge_sha, MERGE_SHA);
  const ledger = JSON.parse(fs.readFileSync(path.join(f.graphDir, 'pr-ledger.json'), 'utf8'));
  assert.deepEqual(ledger.entries[TICKET], {
    number: 301, head: BRANCH, repo: null, created_at: ledger.entries[TICKET].created_at,
  });

  fs.writeFileSync(f.callsFile, '');
  const repeated = run(f);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '301'), false);
  assert.match(repeated.stdout, /skipped_landed=1/);
});

test('an old ledger branch does not authorize a skip after the canonical branch changes', () => {
  const renamedBranch = 'ticket/T-43-01-renamed-plan-title';
  const merged = { ...pr(301, 'MERGED', BRANCH, EPIC), mergeCommit: { oid: MERGE_SHA } };
  const f = fixture({
    ticket: { branch: renamedBranch },
    ledger: 301,
    previousState: { [TICKET]: priorMergedRow(301) },
    responses: { view: { 301: merged } },
  });

  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '301'));
  assert.equal(state(f)[TICKET].status, 'merged');
  assert.equal(state(f)[TICKET].branch, renamedBranch);
  assert.equal(state(f)[TICKET].pr_branch, BRANCH);
});

test('same-title decoys and prior marker rows never publish positive merge or cleanup evidence', () => {
  const renamed = 'ticket/T-43-01-renamed-plan-title';
  const child = 'T-43-02';
  const decoy = pr(301, 'MERGED');
  for (const variation of ['listing decoy', 'marker history', 'marker with ledger', 'conflicting head', 'conflicting number', 'conflicting repository']) {
    const marker = variation.startsWith('marker');
    const previous = { ...priorMergedRow(), branch: renamed, pr_branch: BRANCH, matched_by: 'marker' };
    const observed = variation === 'conflicting head' ? { ...decoy, headRefName: 'ticket/different' }
      : variation === 'conflicting number' ? { ...decoy, number: 999, headRefName: renamed }
        : variation === 'conflicting repository' ? { ...decoy, repo: 'other/repository' } : decoy;
    const f = fixture({
      tickets: {
        [TICKET]: ticket({ branch: renamed, pr_base: EPIC }),
        [child]: ticket({ branch: 'ticket/T-43-02-child', primary_parent: TICKET, pr_base: renamed, depends_on: [TICKET] }),
      },
      previousState: marker ? { [TICKET]: previous } : undefined,
      ledger: ['listing decoy', 'marker history'].includes(variation) ? undefined : 301,
      responses: { all: [decoy], view: { 301: observed } },
    });
    try {
      const result = run(f, variation === 'listing decoy' ? ['--full'] : []);
      assert.equal(result.status, 0, result.stderr);
      const parent = state(f)[TICKET];
      assert.equal(parent.status, 'pending', variation);
      assert.equal(parent.pr, null, variation);
      assert.equal(parent.merge_sha, undefined, variation);
      assert.equal(parent.reapable, false, variation);
      assert.equal(state(f)[child].ready, false, variation);
      if (variation === 'marker history') assert.equal(fs.existsSync(path.join(f.graphDir, 'pr-ledger.json')), false);
      if (variation === 'marker with ledger') {
        assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '301'));
        assert.equal(run(f).status, 0);
        assert.equal(state(f)[TICKET].pr, null, 'the weak binding stays unresolved on the next sync');
      }
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('a canonical-head lookup keeps conflicts between the listed and numbered PR observations', () => {
  const renamed = 'ticket/T-43-01-renamed';
  const conflicting = { ...pr(301, 'OPEN', 'ticket/unrelated'), title: 'Unrelated work' };
  const canonical = pr(302, 'MERGED', renamed);
  for (const exact of [[], [canonical]]) {
    const f = fixture({ ticket: { branch: renamed }, ledger: 301, responses: {
      open: [conflicting], view: { 301: pr(301, 'MERGED') }, head: { [renamed]: exact },
    } });
    try {
      const result = run(f);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(state(f)[TICKET].pr, exact.length ? 302 : null);
      assert.equal(state(f)[TICKET].status, exact.length ? 'merged' : 'pending');
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('a renamed live PR supplies its observed head for a non-primary cascade', () => {
  const primary = 'T-43-02';
  const primaryBranch = 'ticket/T-43-02-primary';
  const child = 'T-43-03';
  const f = fixture({
    ledger: 301,
    tickets: {
      [TICKET]: ticket({ branch: 'ticket/T-43-01-renamed', pr_base: EPIC }),
      [primary]: ticket({ branch: primaryBranch, pr_base: EPIC }),
      [child]: ticket({ branch: 'ticket/T-43-03-child', pr_base: primaryBranch,
        primary_parent: primary, depends_on: [primary, TICKET] }),
    },
    responses: { open: [pr(301, 'OPEN')], branches: ['main', EPIC, BRANCH, primaryBranch],
      comparisons: { [`main...${EPIC}`]: 0, [`${EPIC}...${primaryBranch}`]: 1 } },
  });
  try {
    const result = run(f);
    assert.equal(result.status, 0, result.stderr);
    const row = state(f)[child];
    assert.equal(row.base, primaryBranch);
    assert.equal(row.ready, true);
    assert.deepEqual(row.cascade_merge, [BRANCH]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('an open ticket-ID follow-up prevents reuse of its previous landed PR', () => {
  const renamedBranch = 'ticket/T-43-01-renamed-plan-title';
  const previous = priorMergedRow(301);
  const unrelatedFollowUp = { ...pr(307, 'OPEN', 'ticket/T-43-01-follow-up'), title: 'unrelated rewrite' };
  const f = fixture({
    ticket: { branch: renamedBranch, title: 'new delivery goal' },
    previousState: { [TICKET]: previous },
    ledger: 301,
    responses: { open: [unrelatedFollowUp], review: [unrelatedFollowUp], view: { 301: pr(301, 'MERGED') } },
  });

  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state(f)[TICKET].status, 'pending');
  assert.equal(state(f)[TICKET].pr, null);
  assert.equal(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '301'), false);
});

test('a new remote branch prevents the previous landed PR from erasing fresh work', () => {
  const renamedBranch = 'ticket/T-43-01-renamed-plan-title';
  const f = fixture({
    ticket: { branch: renamedBranch },
    ledger: 301,
    previousState: { [TICKET]: priorMergedRow(301) },
    responses: {
      view: { 301: { ...pr(301, 'MERGED'), mergeCommit: { oid: MERGE_SHA } } },
      branches: ['main', EPIC, BRANCH, renamedBranch],
    },
  });

  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state(f)[TICKET].status, 'branched');
  assert.equal(state(f)[TICKET].branch, renamedBranch);
  assert.equal(state(f)[TICKET].pr, null);
});

test('finds an open ticket PR in the one bounded open listing', () => {
  const open = pr(302, 'OPEN');
  const f = fixture({ responses: { open: [open], review: [open] } });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const primaryOpenListings = calls(f).filter((args) => args[0] === 'pr' && args[1] === 'list'
    && args.includes('--state') && args[args.indexOf('--state') + 1] === 'open'
    && !(args[args.indexOf('--json') + 1] || '').includes('reviewDecision'));
  assert.equal(primaryOpenListings.length, 1);
  assert.equal(state(f)[TICKET].pr, 302);
  assert.equal(state(f)[TICKET].status, 'pr-open');
  assert.match(result.stdout, /listed_open=1/);
  assert.equal(calls(f).filter(isTicketLookup).length, 0);
});

test('state-sync publishes current human approval evidence for review checkpoints', () => {
  const approved = { ...pr(330, 'OPEN'), reviewDecision: 'APPROVED' };
  const reviewRows = [
    { user: { login: 'alice', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: 'old-head', submitted_at: '2026-09-01T00:00:00Z' },
    { user: { login: 'alice', type: 'User' }, state: 'APPROVED', commit_id: approved.headRefOid, submitted_at: '2026-09-02T00:00:00Z' },
  ];
  const f = fixture({
    ticket: { human_checkpoint: true, checkpoint: 'review' },
    responses: { open: [approved], review: [approved], pullReviews: { 330: reviewRows } },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const row = state(f)[TICKET];
  assert.deepEqual(row.author, { login: 'pr-author' });
  assert.equal('reviewer_bots' in row, false);
  assert.deepEqual(row.approved_reviews, [{
    author: 'alice', state: 'APPROVED', commit_id: approved.headRefOid,
    submitted_at: '2026-09-02T00:00:00Z', user: { login: 'alice', type: 'User' },
  }]);
  assert.equal(row.review_fresh, true);
  assert.equal(needsHuman(ticket({ human_checkpoint: true, checkpoint: 'review' }), row), false,
    'the front consumes the same observed fields rather than synthetic test-only values');
  assert.equal(needsHuman(ticket({ human_checkpoint: true, checkpoint: 'review' }), {
    ...row,
    approved_reviews: [{
      state: 'APPROVED', commit_id: approved.headRefOid,
      user: { login: 'review-helper[bot]', type: 'User' },
    }],
  }), true, 'an account whose login ends in [bot] cannot clear the gate');
  assert.equal(needsHuman(ticket({ human_checkpoint: true, checkpoint: 'review' }), {
    ...row,
    approved_reviews: [{
      state: 'APPROVED', commit_id: approved.headRefOid,
      user: { login: 'pr-author', type: 'User' },
    }],
  }), true, 'the PR author cannot clear their own checkpoint');
  const projected = metadata(f).observation_projection.tickets[TICKET];
  assert.deepEqual(projected.author, row.author);
  assert.equal('reviewer_bots' in projected, false);
  assert.equal(projected.review_fresh, true);
  assert.deepEqual(projected.approved_reviews, row.approved_reviews);
  assert.equal(calls(f).filter((args) => args[0] === 'api' && /\/pulls\/330\/reviews$/.test(args[1])).length, 1,
    'one review-history read supplies every front field');
});

test('unreadable approval history leaves a review checkpoint waiting for a person', () => {
  const approved = { ...pr(331, 'OPEN'), reviewDecision: 'APPROVED' };
  const f = fixture({
    ticket: { human_checkpoint: true, checkpoint: 'review' },
    responses: { open: [approved], review: [approved], pullReviewsRaw: { 331: 'not-json' } },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const row = state(f)[TICKET];
  assert.equal(row.review_fresh, false);
  assert.deepEqual(row.approved_reviews, []);
  assert.equal(needsHuman(ticket({ human_checkpoint: true, checkpoint: 'review' }), row), true);
});

test('a stale bot approval is dropped and a current person approval is fresh', () => {
  const approved = { ...pr(335, 'OPEN'), reviewDecision: 'APPROVED' };
  const reviewRows = [
    { user: { login: 'coderabbitai[bot]', type: 'Bot' }, state: 'APPROVED',
      commit_id: 'old-head', submitted_at: '2026-09-01T00:00:00Z' },
    { user: { login: 'alice', type: 'User' }, state: 'APPROVED',
      commit_id: approved.headRefOid, submitted_at: '2026-09-02T00:00:00Z' },
  ];
  const f = fixture({
    ticket: { human_checkpoint: true, checkpoint: 'review' },
    responses: { open: [approved], review: [approved], pullReviews: { 335: reviewRows } },
  });
  assert.equal(run(f).status, 0);
  const row = state(f)[TICKET];
  assert.equal('reviewer_bots' in row, false);
  assert.equal(row.review_fresh, true);
  assert.equal(needsHuman(ticket({ human_checkpoint: true, checkpoint: 'review' }), row), false);
});

test('a stale bot approval alone is never fresh and no branch rule is consulted', () => {
  const approved = { ...pr(336, 'OPEN'), reviewDecision: 'APPROVED' };
  const f = fixture({
    ticket: { human_checkpoint: true, checkpoint: 'review' },
    responses: { open: [approved], review: [approved], pullReviews: { 336: [
      { user: { login: 'coderabbitai[bot]', type: 'Bot' }, state: 'APPROVED',
        commit_id: 'old-head', submitted_at: '2026-09-01T00:00:00Z' },
    ] } },
  });
  assert.equal(run(f).status, 0);
  const row = state(f)[TICKET];
  assert.equal(row.review_fresh, false);
  assert.equal(needsHuman(ticket({ human_checkpoint: true, checkpoint: 'review' }), row), true);
  assert.ok(!calls(f).some((args) => args[0] === 'api' && /\/rules\/branches\//.test(args[1])));
});

test('a stale human verdict keeps the board aligned with the live guard', () => {
  const approved = { ...pr(334, 'OPEN'), reviewDecision: 'APPROVED' };
  const reviews = [
    { user: { login: 'alice', type: 'User' }, state: 'APPROVED', commit_id: 'old-head', submitted_at: '2026-09-01T00:00:00Z' },
    { user: { login: 'bob', type: 'User' }, state: 'APPROVED', commit_id: approved.headRefOid, submitted_at: '2026-09-02T00:00:00Z' },
  ];
  const f = fixture({
    ticket: { human_checkpoint: true, checkpoint: 'review' },
    responses: { open: [approved], review: [approved], pullReviews: { 334: reviews } },
  });
  assert.equal(run(f).status, 0);
  const row = state(f)[TICKET];
  assert.equal(row.review_fresh, false);
  assert.equal(row.approved_reviews.some((review) => review.user.login === 'bob' && review.commit_id === approved.headRefOid), true);
  assert.equal(needsHuman(ticket({ human_checkpoint: true, checkpoint: 'review' }), row), true,
    'a current approval does not bypass the stale human verdict that blocks the sentinel');
});

test('ordinary tickets and unapproved review checkpoints do not query review history', () => {
  const ordinaryApproved = { ...pr(332, 'OPEN'), reviewDecision: 'APPROVED' };
  const normal = fixture({ responses: { open: [ordinaryApproved], review: [ordinaryApproved] } });
  assert.equal(run(normal).status, 0);
  assert.equal(calls(normal).filter((args) => args[0] === 'api' && /\/pulls\/\d+\/reviews$/.test(args[1])).length, 0);

  const waiting = { ...pr(333, 'OPEN'), reviewDecision: 'CHANGES_REQUESTED' };
  const checkpoint = fixture({
    ticket: { human_checkpoint: true, checkpoint: 'review' },
    responses: { open: [waiting], review: [waiting] },
  });
  assert.equal(run(checkpoint).status, 0);
  assert.equal(calls(checkpoint).filter((args) => args[0] === 'api' && /\/pulls\/\d+\/reviews$/.test(args[1])).length, 0);
});

test('looks up a closed-unmerged PR by its ledger number', () => {
  const closed = pr(303, 'CLOSED');
  const f = fixture({ ledger: 303, responses: { view: { 303: closed } } });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '303'));
  assert.equal(state(f)[TICKET].pr, 303);
  assert.equal(state(f)[TICKET].status, 'branched');
  assert.equal(state(f)[TICKET].merge_sha, undefined);
  assert.match(result.stdout, /looked_up=1/);
});

test('falls back to the ticket branch when its ledger PR number is missing', () => {
  const branchPr = pr(309, 'CLOSED');
  const f = fixture({
    ledger: 308,
    responses: { head: { [BRANCH]: [branchPr] } },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '308'));
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'list' && args.includes('--head')
    && args[args.indexOf('--head') + 1] === BRANCH));
  assert.equal(state(f)[TICKET].pr, 309);
  assert.equal(state(f)[TICKET].status, 'branched');
  assert.match(result.stdout, /looked_up=2/);
});

test('--full re-derives a previously landed ticket from the all-state listing', () => {
  const closed = pr(304, 'CLOSED');
  const f = fixture({
    ledger: 304,
    previousState: { [TICKET]: priorMergedRow(304) },
    responses: { all: [closed] },
  });
  const result = run(f, ['--full']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'list'
    && args.includes('--state') && args[args.indexOf('--state') + 1] === 'all'
    && !args.includes('--head')));
  assert.equal(calls(f).filter(isTicketLookup).length, 0);
  assert.equal(state(f)[TICKET].status, 'branched');
  assert.match(result.stdout, /skipped_landed=0/);
});

test('--full records the merge proof that a later normal sync can reuse', () => {
  const f = fixture({
    ledger: 308,
    responses: { all: [pr(308, 'MERGED'), pr(399, 'MERGED', EPIC, 'main')] },
  });
  const full = run(f, ['--full']);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(state(f)[TICKET].merge_sha, MERGE_SHA);
  assert.deepEqual(state(f)[TICKET].epic_pr, {
    number: 399, branch: EPIC, state: 'MERGED', base: 'main', landed: true, merge_sha: MERGE_SHA,
  });

  fs.writeFileSync(f.callsFile, '');
  const normal = run(f);
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(calls(f).filter(isTicketLookup).length, 0);
  assert.match(normal.stdout, /looked_up=0.*skipped_landed=1/);
});

test('--full refreshes an omitted epic PR from its branch listing instead of historical merge proof', () => {
  const mergedTicketPr = pr(305, 'MERGED');
  const currentEpicPr = pr(400, 'OPEN', EPIC, 'main');
  const f = fixture({
    ledger: 305,
    previousState: { [TICKET]: priorMergedRow(305) },
    responses: {
      all: [mergedTicketPr],
      head: { [EPIC]: [currentEpicPr] },
      comparisons: { [`main...${EPIC}`]: 1 },
    },
  });

  const result = run(f, ['--full']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'list' && args.includes('--head')
    && args[args.indexOf('--head') + 1] === EPIC));
  assert.deepEqual(state(f)[TICKET].epic_pr, {
    number: 400, branch: EPIC, state: 'OPEN', base: 'main', landed: false, head: 'b'.repeat(40),
    checks: { total: 0, failing: 0, pending: 0, none_reported: true, unavailable: false },
  });
});

function openEpicFixture(responses = {}) {
  const epicPr = pr(400, 'OPEN', EPIC, 'main');
  return fixture({
    ledger: 305,
    previousState: { [TICKET]: priorMergedRow(305) },
    responses: {
      all: [pr(305, 'MERGED')],
      head: { [EPIC]: [epicPr] },
      comparisons: { [`main...${EPIC}`]: 1 },
      ...responses,
    },
  });
}

test('an open epic pull request records its failing checks and its head', () => {
  const f = openEpicFixture({ checks: { 400: [
    { name: 'build', state: 'FAILURE', bucket: 'fail' },
    { name: 'lint', state: 'SUCCESS', bucket: 'pass' },
  ] } });
  const result = run(f, ['--full']);
  assert.equal(result.status, 0, result.stderr);
  const proof = state(f)[TICKET].epic_pr;
  assert.deepEqual(proof.checks, { total: 2, failing: 1, pending: 0, none_reported: false, unavailable: false });
  assert.equal(proof.head, 'b'.repeat(40));
  assert.equal(calls(f).filter((args) => args[1] === 'checks' && args[2] === '400').length, 1);
});

test('an unreadable epic check list is unavailable, not green', () => {
  const f = openEpicFixture({ checksFail: ['400'] });
  const result = run(f, ['--full']);
  assert.equal(result.status, 0, result.stderr);
  const checks = state(f)[TICKET].epic_pr.checks;
  assert.equal(checks.unavailable, true);
  assert.equal(checks.none_reported, false);
  assert.equal(checks.failing, 0);
  assert.equal(typeof checks.note, 'string');
  assert.ok(checks.note.length > 0);
});

test('a pdf-review check row is not part of the epic checks', () => {
  const only = openEpicFixture({ checks: { 400: [{ name: 'pdf-review', state: 'FAILURE', bucket: 'fail' }] } });
  assert.equal(run(only, ['--full']).status, 0);
  assert.deepEqual(state(only)[TICKET].epic_pr.checks, { total: 0, failing: 0, pending: 0, none_reported: true, unavailable: false });
  const both = openEpicFixture({ checks: { 400: [
    { name: 'pdf-review', state: 'FAILURE', bucket: 'fail' },
    { name: 'build', state: 'FAILURE', bucket: 'fail' },
  ] } });
  assert.equal(run(both, ['--full']).status, 0);
  assert.deepEqual(state(both)[TICKET].epic_pr.checks, { total: 1, failing: 1, pending: 0, none_reported: false, unavailable: false });
});

test('the epic board entry carries the same checks', () => {
  const f = openEpicFixture({ checks: { 400: [{ name: 'build', state: 'FAILURE', bucket: 'fail' }] } });
  const captured = path.join(f.root, 'epics.json');
  const preload = path.join(f.root, 'epics-preload.cjs');
  const frontTarget = path.join(path.dirname(SCRIPT), 'front.cjs');
  fs.writeFileSync(preload, `const fs=require('fs'),t=${JSON.stringify(frontTarget)},front=require(t);
require.cache[require.resolve(t)].exports={...front,computeFront:(...a)=>{fs.writeFileSync(${JSON.stringify(captured)},JSON.stringify(a[2].epics));return front.computeFront(...a);}};`);
  const result = run(f, ['--full'], { NODE_OPTIONS: '--require=' + preload });
  assert.equal(result.status, 0, result.stderr);
  const epics = Object.values(JSON.parse(fs.readFileSync(captured, 'utf8')));
  assert.deepEqual(epics[0].checks, state(f)[TICKET].epic_pr.checks);
  assert.equal(epics[0].checks.failing, 1);
});

test('a merged epic pull request is not asked for checks', () => {
  const f = fixture({
    ledger: 308,
    responses: { all: [pr(308, 'MERGED'), pr(399, 'MERGED', EPIC, 'main')] },
  });
  assert.equal(run(f, ['--full']).status, 0);
  assert.equal(calls(f).filter((args) => args[1] === 'checks' && args[2] === '399').length, 0);
  const proof = state(f)[TICKET].epic_pr;
  assert.equal('checks' in proof, false);
  assert.equal('head' in proof, false);
});

test('re-derives a ticket while its epic PR is still open', () => {
  const epicPr = pr(399, 'OPEN', EPIC, 'main');
  const mergedTicketPr = pr(305, 'MERGED');
  const f = fixture({
    ledger: 305,
    previousState: { [TICKET]: priorMergedRow(305, 'OPEN', false) },
    responses: {
      open: [epicPr],
      review: [epicPr],
      view: { 305: mergedTicketPr },
      comparisons: { [`main...${EPIC}`]: 1 },
    },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '305'));
  assert.match(result.stdout, /looked_up=1.*skipped_landed=0/);
  assert.equal(state(f)[TICKET].status, 'merged');
  assert.equal(state(f)[TICKET].merge_sha, MERGE_SHA);
});

test('an open follow-up PR takes precedence over an older landed ticket row', () => {
  const followUp = pr(307, 'OPEN');
  const f = fixture({
    ledger: 306,
    previousState: { [TICKET]: priorMergedRow(306) },
    responses: { open: [followUp], review: [followUp] },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state(f)[TICKET].pr, 307);
  assert.equal(state(f)[TICKET].status, 'pr-open');
  assert.match(result.stdout, /looked_up=0.*skipped_landed=0/);
});

test('malformed successful open-list JSON cannot authorize a landed skip', () => {
  const previous = priorMergedRow(301);
  const followUp = pr(310, 'OPEN');
  const f = fixture({
    ledger: 301,
    previousState: { [TICKET]: previous },
    responses: {
      openRaw: '{not-json',
      view: { 301: pr(301, 'MERGED') },
      head: { [BRANCH]: [followUp] },
    },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '301'));
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'list' && args.includes('--head')
    && args[args.indexOf('--head') + 1] === BRANCH));
  assert.equal(state(f)[TICKET].pr, 310);
  assert.equal(state(f)[TICKET].status, 'pr-open');
  assert.match(result.stdout, /looked_up=2.*skipped_landed=0/);

  const unreadableHead = fixture({
    ledger: 301,
    previousState: { [TICKET]: previous },
    responses: {
      openRaw: '{not-json',
      view: { 301: pr(301, 'MERGED') },
      headRaw: { [BRANCH]: '{not-json' },
    },
  });
  const unknown = run(unreadableHead);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(state(unreadableHead)[TICKET].status, 'branched');
  assert.equal(state(unreadableHead)[TICKET].pr, null);
  assert.equal(state(unreadableHead)[TICKET].merge_sha, undefined);
  assert.equal(state(unreadableHead)[TICKET].reapable, false);
  assert.match(unknown.stdout, /skipped_landed=0/);
});

test('a truncated open listing resolves the ticket head before skipping a landed row', () => {
  const crowdedListing = Array.from({ length: 10 }, (_, index) => ({
    ...pr(500 + index, 'OPEN', `feature/other-${index}`, 'main'),
    title: `unrelated change ${index}`,
  }));
  const followUp = pr(311, 'OPEN');
  const f = fixture({
    limit: 10,
    ledger: 301,
    previousState: { [TICKET]: priorMergedRow(301) },
    responses: {
      open: crowdedListing,
      review: crowdedListing,
      head: { [BRANCH]: [followUp] },
      view: { 301: pr(301, 'MERGED') },
    },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'list' && args.includes('--head')
    && args[args.indexOf('--head') + 1] === BRANCH));
  assert.equal(state(f)[TICKET].pr, 311);
  assert.equal(state(f)[TICKET].status, 'pr-open');
  assert.match(result.stdout, /skipped_landed=0/);
});

test('refreshes reap safety on a skipped landed ticket when an open PR targets its branch', () => {
  const dependent = { ...pr(312, 'OPEN', 'ticket/T-43-02-child', BRANCH), title: 'child change' };
  const f = fixture({
    ledger: 301,
    previousState: { [TICKET]: priorMergedRow(301) },
    responses: { open: [dependent], review: [dependent] },
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(f).filter(isTicketLookup).length, 0);
  assert.equal(state(f)[TICKET].reapable, false);
  assert.deepEqual(state(f)[TICKET].reap_blocked_by, { open_from_branch: [], open_onto_branch: [312] });
  assert.match(result.stdout, /skipped_landed=1/);
});

test('foreign ticket and epic architecture consumers use planning root and refuse unavailable checkout', () => {
  const repo = 'acme/other';
  const ticketPr = {...pr(401,'OPEN',BRANCH,'main'),baseRefOid:'c'.repeat(40)};
  const epicPr = {...pr(399,'OPEN',EPIC,'main'),baseRefOid:'c'.repeat(40)};
  const f = fixture({ticket:{repo},responses:{open:[ticketPr,epicPr],review:[ticketPr,epicPr],view:{401:ticketPr,399:epicPr},comparisons:{[`main...${EPIC}`]:1}}});
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(),'sync-foreign-'));
  const {execFileSync} = require('child_process');
  try {
    for (const checkout of [f.root,foreign]) execFileSync('git',['-C',checkout,'init'],{stdio:'ignore'});
    execFileSync('git',['-C',foreign,'remote','add','origin','https://github.com/'+repo+'.git']);
    const common = checkout => execFileSync('git',['-C',checkout,'rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8'}).trim();
    assert.notEqual(common(f.root),common(foreign));
    const configPath = path.join(f.root,'.planning/config.json');
    const config = JSON.parse(fs.readFileSync(configPath));
    config.pipeline.repos = {[repo]:foreign};
    fs.writeFileSync(configPath,JSON.stringify(config));
    const graphPath = path.join(f.graphDir,'tickets.json');
    const graph = JSON.parse(fs.readFileSync(graphPath));
    graph.epics['43'].repos = [repo];
    fs.writeFileSync(graphPath,JSON.stringify(graph));
    const observed = path.join(f.root,'verdict-calls.jsonl');
    const epicObserved = path.join(f.root,'epic-observations.json');
    const preload = path.join(f.root,'verdict-preload.cjs');
    const artifactModule = path.join(path.dirname(SCRIPT),'role-artifact.cjs');
    const frontModule = path.join(path.dirname(SCRIPT),'front.cjs');
    fs.writeFileSync(preload, `const fs=require('fs'),target=${JSON.stringify(artifactModule)};
const original=require(target);
const observe=(role,input)=>{fs.appendFileSync(${JSON.stringify(observed)},JSON.stringify({role,input})+'\\n');return {authenticated:true,verdict:'conform',pr:input.pr,head:input.head,fixture_role:role};};
require.cache[require.resolve(target)].exports={...original,currentArchitectureVerdict:input=>observe('architecture',input)};
const frontTarget=${JSON.stringify(frontModule)},front=require(frontTarget);
require.cache[require.resolve(frontTarget)].exports={...front,computeFront:(...args)=>{fs.writeFileSync(${JSON.stringify(epicObserved)},JSON.stringify(args[2].epics));return front.computeFront(...args);}};`);
    const env = {NODE_OPTIONS:'--require='+preload};
    const result = run(f,[],env);
    assert.equal(result.status,0,result.stderr);
    const observations = () => fs.readFileSync(observed,'utf8').trim().split('\n').map(JSON.parse);
    const inputs = observations();
    assert.deepEqual(inputs.map(({input})=>input.pr).sort(),[399,401]);
    for (const {input} of inputs) {
      assert.equal(input.worktreePath,fs.realpathSync(f.root));
      assert.equal(input.graphDir,fs.realpathSync(f.graphDir));
      assert.equal(input.repo,repo);
      assert.equal(input.head,'b'.repeat(40));
      assert.equal(input.baseCommit,'c'.repeat(40));
      assert.equal(input.headBranch,input.pr===401?BRANCH:EPIC);
      assert.equal(input.baseName,'main');
    }
    const epicObservation = () => Object.values(JSON.parse(fs.readFileSync(epicObserved)))[0];
    const assertRoles = (entry,number) => {
      assert.deepEqual(entry.authenticated_architecture,{authenticated:true,verdict:'conform',pr:number,head:'b'.repeat(40),fixture_role:'architecture'});
    };
    assertRoles(state(f)[TICKET],401);
    assertRoles(epicObservation(),399);
    assert.equal(epicObservation().repo,repo);
    assert.equal(epicObservation().pr.headRefOid,'b'.repeat(40));
    assert.equal(epicObservation().pr.baseRefOid,'c'.repeat(40));
    const views = calls(f).filter(args=>args[0]==='pr'&&args[1]==='view');
    for (const number of ['401','399']) {
      assert.equal(views.filter(args=>args[2]===number).length,2);
    }
    fs.unlinkSync(observed);
    const responses = JSON.parse(fs.readFileSync(f.responseFile));
    responses.view['401'] = {...ticketPr,headRefOid:'d'.repeat(40)};
    fs.writeFileSync(f.responseFile,JSON.stringify(responses));
    const moved = run(f,[],env);
    assert.equal(moved.status,0,moved.stderr);
    const movedInputs = observations().filter(({input})=>input.pr===401);
    assert.deepEqual(movedInputs.map(({role})=>role),['architecture']);
    for (const {input} of movedInputs) assert.equal(input.head,'d'.repeat(40));
    assert.equal(state(f)[TICKET].authenticated_architecture,null);
    assertRoles(epicObservation(),399);
    responses.view['401'] = ticketPr;
    fs.writeFileSync(f.responseFile,JSON.stringify(responses));
    fs.unlinkSync(observed);
    const persisted = JSON.parse(fs.readFileSync(configPath));
    const absent = foreign + '-missing';
    fs.rmSync(foreign,{recursive:true,force:true});
    assert.equal(fs.existsSync(foreign),false);
    assert.equal(fs.existsSync(absent),false);
    const enclosing = spawnSync('git',['-C',path.dirname(absent),'rev-parse','--show-toplevel'],{encoding:'utf8'});
    assert.equal(enclosing.status,128,enclosing.stderr);
    assert.match(enclosing.stderr,/not a git repository/);
    assert.equal(fs.existsSync(path.join(f.root,'.git')),true);
    for (const namespace of ['pipeline','delivery_pipeline']) {
      persisted[namespace] = {...persisted[namespace],repos:{...persisted[namespace]?.repos,[repo]:absent}};
    }
    fs.writeFileSync(configPath,JSON.stringify(persisted));
    const effective = require(path.join(path.dirname(SCRIPT),'pipeline-config.cjs')).loadConfig(f.root);
    assert.equal(effective.valid,true);
    assert.equal(effective.config.repos[repo],absent);
    const resolution = require(path.join(path.dirname(SCRIPT),'repo-resolve.cjs')).resolveRepository({
      ticket:TICKET,repo,config:effective.config,configValid:effective.valid,projectRoot:f.root,
    });
    assert.equal(resolution.executable,false);
    assert.equal(resolution.resolution,'track-only');
    const missing = run(f,[],env);
    assert.equal(missing.status,0,missing.stderr);
    assert.equal(fs.existsSync(observed),false);
    assert.equal(state(f)[TICKET].authenticated_architecture,null);
    assert.equal(epicObservation().authenticated_architecture,null);
    assert.match(missing.stdout,/track-only/);
  } finally {
    fs.rmSync(foreign,{recursive:true,force:true});
    fs.rmSync(f.root,{recursive:true,force:true});
  }
});

suite('state-sync — base after the phase epic lands on the integration branch');

const CHILD = 'T-43-02';
const CHILD_BRANCH = `ticket/${CHILD}-child`;
const EPIC_MERGE_SHA = 'e'.repeat(40);

function stackedTickets() {
  return {
    [TICKET]: ticket(),
    [CHILD]: ticket({ branch: CHILD_BRANCH, title: 'child', depends_on: [TICKET], primary_parent: TICKET, pr_base: BRANCH }),
  };
}

function childPr(base) {
  return { ...pr(402, 'OPEN', CHILD_BRANCH, base), title: `${CHILD}: child`, baseRefOid: 'c'.repeat(40) };
}

function epicPr(state, base = 'main', mergeCommit = state === 'MERGED' ? { oid: EPIC_MERGE_SHA } : null) {
  return { ...pr(399, state, EPIC, base), title: 'phase 43 epic', mergeCommit };
}

function retiredEpicFixture({ epic = epicPr('MERGED'), childBase = 'main', openEpic = false } = {}) {
  const child = childPr(childBase);
  const open = openEpic ? [child, epic] : [child];
  return fixture({
    tickets: stackedTickets(),
    ledger: 301,
    previousState: { [TICKET]: priorMergedRow(301, 'OPEN', false) },
    responses: {
      open, review: open,
      view: { 301: pr(301, 'MERGED'), 399: epic },
      branches: ['main', EPIC, BRANCH, CHILD_BRANCH],
      comparisons: { [`main...${EPIC}`]: 3 },
    },
  });
}

function reviewBase(f, prBase) {
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete gitEnv[key];
  const git = (...args) => spawnSync('git', ['-C', f.root, ...args], { env: gitEnv, encoding: 'utf8' });
  if (!fs.existsSync(path.join(f.root, '.git'))) {
    git('init', '-q', '-b', CHILD_BRANCH);
    git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'n'); git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', 'git@github.com:acme/demo.git');
    fs.writeFileSync(path.join(f.root, 'app.js'), 'const value = 1;\n');
    git('add', 'app.js'); git('commit', '-qm', 'seed');
    for (const ref of ['main', EPIC]) git('update-ref', `refs/remotes/origin/${ref}`, 'HEAD');
  }
  const gate = require('../../plugins/delivery-pipeline/scripts/publish-gate.cjs');
  return gate.baseFor(f.root, 'origin/main', { managed: true, branch: CHILD_BRANCH, projectRoot: f.root,
    graphDir: f.graphDir, lookupPr: () => ({ headRefName: CHILD_BRANCH, baseRefName: prBase }) });
}

function boardBase(f, requestedBase = BRANCH) {
  const { resolveTicketBase } = require('../../plugins/delivery-pipeline/scripts/ticket-base.cjs');
  const graph = JSON.parse(fs.readFileSync(path.join(f.graphDir, 'tickets.json'), 'utf8'));
  return resolveTicketBase({ ticket: CHILD, requestedBase, graph, state: state(f) });
}

test('a merged parent inside a still-open epic keeps its child on the epic', () => {
  const f = retiredEpicFixture({ epic: epicPr('OPEN'), childBase: EPIC, openEpic: true });
  try {
    const result = run(f);
    assert.equal(result.status, 0, result.stderr);
    const child = state(f)[CHILD];
    assert.equal(child.base, EPIC);
    assert.equal(child.epic_retired, undefined);
    assert.match(child.base_reason, /is MERGED/);
    assert.equal(boardBase(f), EPIC);
    assert.equal(reviewBase(f, EPIC).base, `origin/${EPIC}`);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('an epic branch re-cut after its landing is live again and keeps its tickets on the epic', () => {
  for (const [status, base] of [['ahead', EPIC], ['identical', EPIC], ['diverged', 'main']]) {
    const f = retiredEpicFixture();
    const responses = JSON.parse(fs.readFileSync(f.responseFile, 'utf8'));
    responses.comparisons[`${EPIC_MERGE_SHA}...${EPIC}`] = status;
    fs.writeFileSync(f.responseFile, JSON.stringify(responses));
    try {
      const result = run(f);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(state(f)[CHILD].base, base, status);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('an unreadable re-cut check keeps a proven retirement and otherwise holds the epic tickets', () => {
  const edit = (f, change) => {
    const responses = JSON.parse(fs.readFileSync(f.responseFile, 'utf8'));
    change(responses);
    fs.writeFileSync(f.responseFile, JSON.stringify(responses));
  };
  for (const proven of [true, false]) {
    const f = retiredEpicFixture();
    try {
      edit(f, (r) => { r.open = []; r.review = []; r.branches = ['main', EPIC, BRANCH]; r.comparisons[`${EPIC_MERGE_SHA}...${EPIC}`] = 'diverged'; });
      if (proven) assert.equal(run(f).status, 0);
      edit(f, (r) => { r.failComparison = `${EPIC_MERGE_SHA}...${EPIC}`; });
      const result = run(f);
      assert.equal(result.status, 0, result.stderr);
      const row = state(f)[CHILD];
      assert.deepEqual([row.base, row.ready], proven ? ['main', true] : [EPIC, false], JSON.stringify(row));
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('a pushed branch without commits of its own leaves the ticket pending', () => {
  for (const [ahead, status] of [[0, 'pending'], [2, 'branched']]) {
    const f = fixture({ ticket: { pr_base: EPIC }, responses: { comparisons: { [`main...${EPIC}`]: 0, [`${EPIC}...${BRANCH}`]: ahead } } });
    try {
      const result = run(f);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(state(f)[TICKET].status, status);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('a verified merged epic moves the retargeted child to main for every consumer, and repeated syncs keep it', () => {
  const f = retiredEpicFixture();
  try {
    const result = run(f);
    assert.equal(result.status, 0, result.stderr);
    const board = state(f);
    const child = board[CHILD];
    assert.equal(child.base, 'main');
    assert.equal(child.pr_base, 'main');
    assert.deepEqual(child.epic_retired, { number: 399, branch: EPIC, state: 'MERGED', base: 'main', merge_sha: EPIC_MERGE_SHA });
    assert.match(child.base_reason, new RegExp(`landed on main via PR #399 \\(merge ${EPIC_MERGE_SHA}\\)`));
    assert.match(child.base_reason, new RegExp(`${TICKET} stays merged into ${EPIC}`));
    assert.equal(board[TICKET].merged_into, EPIC);
    assert.equal(board[TICKET].epic_pr.merge_sha, EPIC_MERGE_SHA);
    assert.equal(child.architecture.required, true);
    assert.equal(child.merge_scope, 'integration');
    assert.equal(boardBase(f), 'main');
    assert.equal(boardBase(f, 'main'), 'main');
    const context = reviewBase(f, 'main');
    assert.equal(context.base, 'origin/main');
    assert.equal(context.base_source, 'pull-request');
    assert.equal(context.ticket, CHILD);

    for (let round = 0; round < 2; round++) {
      fs.writeFileSync(f.callsFile, '');
      const repeated = run(f);
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.equal(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '399'), false);
      assert.equal(state(f)[CHILD].base, 'main');
      assert.deepEqual(state(f)[CHILD].epic_retired, child.epic_retired);
      assert.equal(state(f)[TICKET].merged_into, EPIC);
      assert.equal(boardBase(f), 'main');
      assert.equal(reviewBase(f, 'main').base, 'origin/main');
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a legacy merged-epic proof without its merge commit is re-verified before the child leaves the epic', () => {
  const f = retiredEpicFixture();
  try {
    const previous = priorMergedRow(301, 'MERGED', false);
    fs.writeFileSync(path.join(f.graphDir, 'delivery-state.json'), JSON.stringify({ [TICKET]: previous }));
    const result = run(f);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '399'));
    assert.equal(state(f)[CHILD].base, 'main');
    assert.equal(state(f)[CHILD].epic_retired.merge_sha, EPIC_MERGE_SHA);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('an unverified epic or an arbitrary retarget to main stays fail closed', () => {
  const cases = {
    'closed-unmerged epic PR': { epic: epicPr('CLOSED') },
    'epic merged into another branch': { epic: epicPr('MERGED', 'release') },
    'merged epic without a merge commit': { epic: epicPr('MERGED', 'main', null) },
    'open epic, ticket PR retargeted to main': { epic: epicPr('OPEN'), openEpic: true },
  };
  for (const [name, options] of Object.entries(cases)) {
    const f = retiredEpicFixture(options);
    try {
      const result = run(f);
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      const child = state(f)[CHILD];
      assert.equal(child.base, EPIC, name);
      assert.equal(child.pr_base, 'main', name);
      assert.equal(child.epic_retired, undefined, name);
      assert.throws(() => reviewBase(f, 'main'), /PR base main conflicts with recorded base/, name);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('architecture evidence bound to the retired epic base is not accepted for the main base', () => {
  const { computeFront } = require('../../plugins/delivery-pipeline/scripts/front.cjs');
  const epicSha = 'd'.repeat(40);
  const row = {
    status: 'pr-open', pr: 402, draft: false, pr_base: 'main', base: 'main', epic: EPIC,
    integration_branch: 'main', merge_scope: 'integration', review_decision: 'APPROVED',
    head_sha: 'b'.repeat(40), pr_base_sha: 'c'.repeat(40),
    checks: { total: 1, failing: 0, pending: 0, none_reported: false, unavailable: false },
  };
  const verdict = { authenticated: true, verdict: 'conform', pr: 402, head: 'b'.repeat(40) };
  const epicBound = computeFront({ [CHILD]: {} }, { [CHILD]: { ...row,
    authenticated_architecture: { ...verdict, base: EPIC, base_commit: epicSha } } });
  assert.deepEqual(epicBound.actionable.finalize, [CHILD]);
  assert.match(epicBound.why[CHILD], /fresh authenticated architecture verdict/);
  const mainBound = computeFront({ [CHILD]: {} }, { [CHILD]: { ...row,
    authenticated_architecture: { ...verdict, base: 'main', base_commit: 'c'.repeat(40) } } });
  assert.deepEqual(mainBound.actionable.finalize, []);
  assert.deepEqual(mainBound.waiting.merge_human, [CHILD]);
});


const GRAND = 'T-43-03';
const GRAND_BRANCH = `ticket/${GRAND}-grandchild`;

function chainTickets() {
  return {
    ...stackedTickets(),
    [GRAND]: ticket({ branch: GRAND_BRANCH, title: 'grandchild', depends_on: [CHILD], primary_parent: CHILD, pr_base: CHILD_BRANCH }),
  };
}

function pendingChildFixture({ epic, childMergedInto, openEpic = false }) {
  const merged = { ...pr(402, 'MERGED', CHILD_BRANCH, childMergedInto), title: `${CHILD}: child`, mergeCommit: { oid: 'c'.repeat(40) } };
  const open = openEpic ? [epic] : [];
  return fixture({
    tickets: chainTickets(),
    ledger: 301,
    previousState: { [TICKET]: priorMergedRow(301, 'MERGED', true) },
    responses: {
      open, review: open,
      view: { 301: pr(301, 'MERGED'), 399: epic },
      head: { [CHILD_BRANCH]: [merged] },
      branches: ['main', EPIC, BRANCH],
      comparisons: { [`main...${EPIC}`]: openEpic ? 2 : 0 },
    },
  });
}

function grandBase(f) {
  const { resolveTicketBase } = require('../../plugins/delivery-pipeline/scripts/ticket-base.cjs');
  const graph = JSON.parse(fs.readFileSync(path.join(f.graphDir, 'tickets.json'), 'utf8'));
  return resolveTicketBase({ ticket: GRAND, requestedBase: CHILD_BRANCH, graph, state: state(f) });
}

test('a pending child of a parent merged into main after the epic PR merged targets main (T-13-07 shape)', () => {
  const f = pendingChildFixture({ epic: epicPr('MERGED'), childMergedInto: 'main' });
  try {
    for (let round = 0; round < 3; round++) {
      fs.writeFileSync(f.callsFile, '');
      const result = run(f);
      assert.equal(result.status, 0, result.stderr);
      const board = state(f);
      assert.equal(board[TICKET].merged_into, EPIC);
      assert.equal(board[TICKET].epic_pr.merge_sha, undefined);
      assert.equal(board[CHILD].status, 'merged');
      assert.equal(board[CHILD].merged_into, 'main');
      const grand = board[GRAND];
      assert.equal(grand.status, 'pending');
      assert.equal(grand.pr, null);
      assert.equal(grand.base, 'main', `round ${round}`);
      assert.equal(grand.integration_branch, 'main');
      assert.deepEqual(grand.epic_retired, { number: 399, branch: EPIC, state: 'MERGED', base: 'main', merge_sha: EPIC_MERGE_SHA });
      assert.match(grand.base_reason, new RegExp(`${GRAND} has no open PR yet — the base is main; ${CHILD} stays merged into main`));
      assert.equal(grand.ready, true);
      assert.equal(grandBase(f), 'main');
      const viewed = calls(f).some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '399');
      assert.equal(viewed, round === 0, `round ${round} epic lookup`);
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a pending child of a parent merged into a still-open epic stays on the epic', () => {
  const f = pendingChildFixture({ epic: epicPr('OPEN'), childMergedInto: EPIC, openEpic: true });
  try {
    const result = run(f);
    assert.equal(result.status, 0, result.stderr);
    const grand = state(f)[GRAND];
    assert.equal(grand.base, EPIC);
    assert.equal(grand.epic_retired, undefined);
    assert.equal(grandBase(f), EPIC);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a parent merged into main while the epic is not verified merged stays fail closed', () => {
  const cases = {
    'open epic': { epic: epicPr('OPEN'), openEpic: true },
    'closed-unmerged epic': { epic: epicPr('CLOSED') },
    'merged epic without a merge commit': { epic: epicPr('MERGED', 'main', null) },
  };
  for (const [name, options] of Object.entries(cases)) {
    const f = pendingChildFixture({ ...options, childMergedInto: 'main' });
    try {
      const result = run(f);
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      const grand = state(f)[GRAND];
      assert.equal(grand.base, EPIC, name);
      assert.equal(grand.epic_retired, undefined, name);
      assert.throws(() => grandBase(f), { code: 'BOARD_MISMATCH' }, name);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

suite('state-sync — --scope limits the published board to the run\'s tickets');

const OUT = 'T-43-02';
function scopeFixture() {
  return fixture({ tickets: {
    [TICKET]: ticket(),
    [OUT]: ticket({ branch: 'ticket/T-43-02-other', title: 'other' }),
  } });
}
function front(f) {
  return JSON.parse(fs.readFileSync(path.join(f.graphDir, 'delivery-front.json'), 'utf8'));
}
function inAnyBucket(board, id) {
  return JSON.stringify([board.actionable, board.waiting, board.parked]).includes(id);
}

test('without the flag both tickets are listed and no scope_by_run key is written', () => {
  const f = scopeFixture();
  try {
    const result = run(f);
    assert.equal(result.status, 0, result.stderr);
    const board = front(f);
    assert.deepEqual(board.actionable.execute, [TICKET, OUT]);
    assert.ok(!('scope_by_run' in board));
    assert.ok(!/outside this run:/.test(result.stdout));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a scope naming every ticket equals the unscoped front but for the scope list and stamps', () => {
  const plain = scopeFixture();
  const scoped = scopeFixture();
  try {
    assert.equal(run(plain).status, 0);
    const result = run(scoped, ['--scope', `${TICKET},${OUT}`]);
    assert.equal(result.status, 0, result.stderr);
    const drop = ['scope_by_run', 'generated_at', 'observed_at', 'generation', 'dispatches_applied_at'];
    const strip = (board) => Object.fromEntries(Object.entries(board).filter(([k]) => !drop.includes(k)));
    assert.deepEqual(strip(front(scoped)), strip(front(plain)));
    assert.deepEqual(front(scoped).scope_by_run, [TICKET, OUT]);
  } finally {
    fs.rmSync(plain.root, { recursive: true, force: true });
    fs.rmSync(scoped.root, { recursive: true, force: true });
  }
});

test('a scope of one ticket keeps the other out of every bucket but not out of the state', () => {
  const f = scopeFixture();
  try {
    const result = run(f, ['--scope', TICKET]);
    assert.equal(result.status, 0, result.stderr);
    const board = front(f);
    assert.deepEqual(board.actionable.execute, [TICKET]);
    assert.equal(board.actionable_count, 1);
    assert.ok(!inAnyBucket(board, OUT));
    assert.deepEqual(board.scope_by_run, [TICKET]);
    assert.deepEqual(Object.keys(state(f)).sort(), [TICKET, OUT]);
    const lines = result.stdout.split('\n');
    const outside = lines.indexOf(`outside this run: ${OUT}`);
    assert.ok(outside >= 0, result.stdout);
    assert.ok(outside < lines.findIndex(l => l.startsWith('front:')));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('the mirror scope publishes the mirror board', () => {
  const f = scopeFixture();
  try {
    assert.equal(run(f, ['--scope', OUT]).status, 0);
    const board = front(f);
    assert.deepEqual(board.actionable.execute, [OUT]);
    assert.ok(!inAnyBucket(board, TICKET));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a merged in-scope ticket leaves the other ticket outside and listed', () => {
  const f = fixture({
    tickets: { [TICKET]: ticket(), [OUT]: ticket({ branch: 'ticket/T-43-02-other', title: 'other' }) },
    ledger: 301,
    previousState: { [TICKET]: priorMergedRow(301) },
  });
  try {
    const result = run(f, ['--scope', TICKET]);
    assert.equal(result.status, 0, result.stderr);
    const board = front(f);
    assert.equal(board.actionable_count, 0);
    assert.ok(!inAnyBucket(board, OUT));
    assert.match(result.stdout, new RegExp(`outside this run: ${OUT}`));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a bad scope is refused before anything is written', () => {
  const cases = {
    unknown: { args: ['--scope', 'T-43-99'], env: {}, text: /T-43-99/ },
    empty: { args: ['--scope', ''], env: {}, text: /--scope/ },
    binding: { args: ['--scope', TICKET, '--epic-binding', '{}'], env: {}, text: /--scope/ },
    inherited: { args: ['--scope', TICKET], env: { SHIPYARD_EPIC_BINDING: '{}' }, text: /--scope/ },
  };
  for (const [name, c] of Object.entries(cases)) {
    const f = scopeFixture();
    try {
      const result = run(f, c.args, c.env);
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, c.text, name);
      assert.match(result.stderr, /--scope/, name);
      assert.ok(!fs.existsSync(path.join(f.graphDir, 'delivery-front.json')), name);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('the scope is per call: a later call without the flag restores the full board', () => {
  const f = scopeFixture();
  try {
    assert.equal(run(f, ['--scope', TICKET]).status, 0);
    assert.equal(run(f).status, 0);
    const board = front(f);
    assert.deepEqual(board.actionable.execute, [TICKET, OUT]);
    assert.ok(!('scope_by_run' in board));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

suite('state-sync - --scope keeps the repair of a held shared failure');

function repairScopeFixture(withCauses = true) {
  const mk = (n, extra = {}) => ticket({ branch: `ticket/T-43-0${n}-x`, title: `t${n}`, ...extra });
  const f = fixture({ tickets: {
    'T-43-01': mk(1), 'T-43-02': mk(2), 'T-43-03': mk(3, { depends_on: ['T-43-04'] }),
    'T-43-04': mk(4), 'T-43-05': mk(5),
  } });
  if (withCauses) {
    const head = 'd'.repeat(40);
    const at = '2026-01-01T00:00:00.000Z';
    fs.writeFileSync(path.join(f.graphDir, 'ci-causes.json'), JSON.stringify({ schema: 'shipyard.ci-causes.v1', causes: {
      '0123456789abcdef': { file: 'x.js', error_class: 'e', base: { pr: 9, head },
        tickets: { 'T-43-01': { head, at }, 'T-43-02': { head, at } },
        repair: { attempts: 0, tickets: ['T-43-03'] } },
    } }));
  }
  return f;
}

test('a listed ticket with a recorded cause brings its repair and that repair\'s dependencies', () => {
  const f = repairScopeFixture();
  try {
    const result = run(f, ['--scope', 'T-43-01']);
    assert.equal(result.status, 0, result.stderr);
    const board = front(f);
    assert.deepEqual(board.scope_by_run, ['T-43-01', 'T-43-03', 'T-43-04']);
    assert.ok(board.actionable.execute.includes('T-43-04'));
    assert.ok(!inAnyBucket(board, 'T-43-02'));
    assert.ok(!inAnyBucket(board, 'T-43-05'));
    assert.match(result.stdout, /outside this run: T-43-02, T-43-05/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('without the flag, a parked repair or no cause record the scope is the list as given', () => {
  const plain = repairScopeFixture();
  const parked = repairScopeFixture();
  const none = repairScopeFixture(false);
  try {
    assert.equal(run(plain).status, 0);
    assert.ok(!('scope_by_run' in front(plain)));
    assert.equal(run(parked, ['--scope', 'T-43-01', '--parked', 'T-43-03']).status, 0);
    assert.deepEqual(front(parked).scope_by_run, ['T-43-01']);
    assert.equal(run(none, ['--scope', 'T-43-01']).status, 0);
    assert.deepEqual(front(none).scope_by_run, ['T-43-01']);
  } finally {
    for (const f of [plain, parked, none]) fs.rmSync(f.root, { recursive: true, force: true });
  }
});

suite('state-sync - the published board holds a shared failure behind its repair');

const REPAIR = 'T-43-02';
const REPAIR_BRANCH = 'ticket/T-43-02-repair';
function heldFixture(withRecord, extra = {}) {
  const repairPr = pr(302, 'OPEN', REPAIR_BRANCH);
  const f = fixture({
    tickets: { [TICKET]: ticket(), [REPAIR]: ticket({ branch: REPAIR_BRANCH, title: 'repair' }) },
    responses: {
      open: [pr(301, 'OPEN'), repairPr], all: [pr(301, 'OPEN'), repairPr],
      branches: ['main', EPIC, BRANCH, REPAIR_BRANCH],
      checks: {
        301: [{ name: 'build', state: 'FAILURE', bucket: 'fail' }],
        302: [{ name: 'build', state: 'PENDING', bucket: 'pending' }],
      },
      ...extra,
    },
  });
  if (withRecord) {
    const head = 'b'.repeat(40);
    fs.writeFileSync(path.join(f.graphDir, 'ci-causes.json'), JSON.stringify({ schema: 'shipyard.ci-causes.v1', causes: {
      '0123456789abcdef': { file: 'x.js', error_class: 'e', base: { pr: 9, head },
        tickets: { [TICKET]: { head, at: '2026-01-01T00:00:00.000Z' } },
        repair: { attempts: 0, tickets: [REPAIR] } } } }));
  }
  return f;
}
function cleanEnv(f, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(?:SHIPYARD_|GSD_|CLAUDE_|CODEX_)/.test(key)) delete env[key];
  return { ...env, HOME: path.join(f.root, 'home'), ...extra };
}
function cliFront(f, script, args) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: f.root, encoding: 'utf8', env: cleanEnv(f) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('the published file, front.cjs and ci-wait agree on a held red ticket', () => {
  const f = heldFixture(true);
  try {
    assert.equal(run(f).status, 0);
    const board = front(f);
    assert.deepEqual(board.actionable.fix, []);
    assert.ok(board.waiting.parent.includes(TICKET));
    assert.equal(board.parent_of[TICKET], REPAIR);
    assert.equal(board.actionable_count, 0);
    const FRONT = path.join(path.dirname(SCRIPT), 'front.cjs');
    const live = cliFront(f, FRONT, ['--json']);
    assert.deepEqual(live.waiting.parent, board.waiting.parent);
    assert.equal(live.parent_of[TICKET], REPAIR);
    assert.equal(run(f, ['--scope', TICKET]).status, 0);
    assert.deepEqual(front(f).scope_by_run, [TICKET, REPAIR]);
    assert.deepEqual(cliFront(f, FRONT, ['--json', '--scope', TICKET]).scope_by_run, [TICKET, REPAIR]);
    assert.equal(run(f).status, 0);
    const wait = spawnSync(process.execPath, [path.join(path.dirname(SCRIPT), 'ci-wait.cjs'), '--json', '--timeout', '2', '--interval', '1'], {
      cwd: f.root, encoding: 'utf8', env: cleanEnv(f, { PATH: f.bin + path.delimiter + process.env.PATH,
        STATE_SYNC_GH_FIXTURE: f.responseFile, STATE_SYNC_GH_CALLS: f.callsFile }) });
    assert.equal(wait.status, 0, wait.stdout + wait.stderr);
    assert.ok(JSON.stringify(JSON.parse(wait.stdout).watched).includes('302'));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('without a record, or with the repair parked, the red ticket stays under fix', () => {
  for (const [record, args] of [[false, []], [true, ['--parked', REPAIR]]]) {
    const f = heldFixture(record);
    try {
      assert.equal(run(f, args).status, 0);
      assert.deepEqual(front(f).actionable.fix, [TICKET]);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

done();
