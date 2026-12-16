'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SOURCE = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const REPO = 'fixture/independent';
const A = 'T-55-01';
const NEXT = 'T-55-02';
const PARK = 'T-55-03';
const CARRIER = 'T-55-04';
const B = 'T-56-01';
const BRANCH = {
  [A]: 'ticket/parent', [NEXT]: 'ticket/successor', [PARK]: 'ticket/park',
  [CARRIER]: 'ticket/carrier', [B]: 'ticket/neighbor',
};
const RENAMED = 'ticket/renamed-parent';
const EPIC_A = 'epic/a';
const EPIC_B = 'epic/b';
const AREA = 'SHIPYARD_PILOT_DIR';

function write(file, value, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
}

const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const hash = value => createHash('sha256').update(value).digest('hex');
const description = result => result.error?.stack || result.stderr + result.stdout;
const output = result => {
  assert.equal(result.status, 0, description(result));
  return JSON.parse(result.stdout);
};
const hold = (result, code) => {
  assert.equal(result.signal, null, description(result));
  assert.notEqual(result.status, 0, description(result));
  assert.match(description(result), code);
};

function fakeGh() {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const area = process.env.SHIPYARD_PILOT_DIR;
  const repo = 'fixture/independent';
  const file = path.join(area, 'remote.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const args = process.argv.slice(2);
  const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const operation = args.slice(0, 2).join(' ');
  const endpoint = (args.find(arg => arg.startsWith('repos/')) || '').replace('{owner}/{repo}', repo);
  const route = endpoint.replace('repos/' + repo, '');
  const ref = name => 'refs/heads/' + name;
  const git = (...argv) => execFileSync('git', ['--git-dir=' + path.join(area, 'remote.git'), ...argv], { encoding: 'utf8' }).trim();
  const head = name => git('rev-parse', '--verify', ref(name));
  const liveHead = row => row.state === 'open' ? head(row.head.ref) : row.head.sha;
  const remote = read();
  const event = data => fs.appendFileSync(path.join(area, 'remote.log'), JSON.stringify(data) + '\n');
  const answer = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
  const record = (kind, pr) => event({ kind, pr: pr.number, head: pr.head.ref, base: pr.base.ref, argv: args });
  const point = remote.pause;
  const pauseOperation = point === 'claim-base' ? 'pr view' : 'pr list';
  if (point && process.env.SHIPYARD_PILOT_PAUSE === point && operation === pauseOperation) {
    fs.writeFileSync(path.join(area, point + '.entered'), '');
    const delay = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 1500 && !fs.existsSync(path.join(area, point + '.release')); i++) {
      Atomics.wait(delay, 0, 0, 10);
    }
    if (!fs.existsSync(path.join(area, point + '.release'))) process.exit(71);
  }
  const save = () => {
    fs.writeFileSync(file + '.new', JSON.stringify(remote));
    fs.renameSync(file + '.new', file);
  };
  const crash = stage => {
    const fault = remote[stage];
    if (fault === 'kill') {
      const file = stage === 'createFault' ? 'publisher.pid' : 'sentinel.pid';
      const owner = Number(fs.readFileSync(path.join(area, file), 'utf8'));
      process.kill(owner, 'SIGKILL');
    }
    if (fault === 'lost' || fault === 'delayed') process.exit(1);
  };
  const rows = Object.values(remote.prs);
  const pr = remote.prs[args[2]] || rows.find(row => row.head.ref === args[2]);
  const visibleBase = row => remote.retargetReadback?.number === row.number ? remote.retargetReadback.base : row.base;
  const check = row => {
    const state = row.checkFailed ? 'FAILURE' : 'SUCCESS';
    return { name: 'fixture CI', status: 'COMPLETED', conclusion: state, state, bucket: row.checkFailed ? 'fail' : 'pass',
      startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z', workflow: 'fixture' };
  };
  const cliPr = row => ({
    number: row.number, state: row.merged ? 'MERGED' : row.state.toUpperCase(), isDraft: row.draft,
    headRefName: row.head.ref,
    headRefOid: Object.hasOwn(row, 'fixtureHeadOid') ? row.fixtureHeadOid ?? undefined : liveHead(row),
    baseRefName: visibleBase(row).ref, baseRefOid: head(visibleBase(row).ref),
    mergedAt: row.merged ? row.merged_at : null, mergeCommit: row.merged ? { oid: row.merge_commit_sha } : null,
    isCrossRepository: false, statusCheckRollup: [check(row)], reviewDecision: null, mergeStateStatus: 'CLEAN',
    createdAt: '2026-01-01T00:00:00Z', url: row.html_url, title: row.title, body: row.body, author: { login: 'fixture' },
  });
  const restPr = row => ({
    ...row, head: { ...row.head, sha: liveHead(row) }, base: { ...visibleBase(row), sha: head(visibleBase(row).ref) },
  });
  if (operation === 'repo view') {
    return answer(flag('--jq') ? 'main\n' : { owner: { login: 'fixture' }, name: 'independent', defaultBranchRef: { name: 'main' } });
  }
  if (operation === 'pr list') {
    const state = flag('--state');
    return answer(rows.filter(row => (!flag('--head') || row.head.ref === flag('--head'))
      && (!state || state === 'all' || row.state === state)).map(cliPr));
  }
  if (operation === 'pr view' && pr) return answer(cliPr(pr));
  if (operation === 'pr checks' && pr) return answer([check(pr)]);
  if (operation === 'pr merge' && pr) {
    if (flag('--match-head-commit') !== pr.head.sha || pr.state !== 'open') process.exit(72);
    record('merge', pr);
    if (remote.mergeFault !== 'queued') {
      const landing = remote.landings?.[pr.number] || remote.landing;
      git('update-ref', ref(pr.base.ref), landing);
      for (const carrier of rows.filter(row => row.state === 'open' && row.head.ref === pr.base.ref)) {
        carrier.head.sha = landing;
      }
      Object.assign(pr, { state: 'closed', merged: true, merge_commit_sha: landing, merged_at: new Date().toISOString() });
      save();
    }
    return crash('mergeFault');
  }
  if (operation === 'pr edit' && pr) {
    if (remote.editFault === 'delayed') remote.retargetReadback = { number: pr.number, base: { ...pr.base } };
    pr.base.ref = flag('--base');
    pr.base.sha = head(pr.base.ref);
    record('edit', pr);
    save();
    return crash('editFault');
  }
  if (operation === 'pr create') {
    const number = 80;
    const edge = name => ({ ref: name, sha: head(name), repo: { full_name: repo } });
    const row = { number, state: 'open', draft: args.includes('--draft'), merged: false,
      head: edge(flag('--head')), base: edge(flag('--base')), title: flag('--title'),
      body: fs.readFileSync(flag('--body-file'), 'utf8'), html_url: 'https://github.com/' + repo + '/pull/' + number, comments: [] };
    if (remote.prs[number]) process.exit(73);
    remote.prs[number] = row;
    record('create', row);
    save();
    crash('createFault');
    return answer(row.html_url + '\n');
  }
  if (operation === 'pr comment' && pr) {
    remote.lastCommentId = (remote.lastCommentId ?? 0) + 1;
    pr.comments.push({
      id: remote.lastCommentId, body: flag('--body'), user: { login: 'fixture' }, created_at: new Date().toISOString(),
    });
    record('comment', pr);
    return save();
  }
  if (operation === 'label create') {
    remote.labels ??= [];
    remote.labels.push({ name: args[2] });
    save();
    return answer('');
  }
  if (operation === 'api graphql') {
    return answer({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
  }
  if (args[0] === 'api' && endpoint.startsWith('repos/' + repo + '/')) {
    if (route === '/branches') {
      const refs = git('for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads').split('\n');
      return answer(refs.map(row => flag('--jq')?.includes('@tsv') ? row : row.split('\t')[0]).join('\n'));
    }
    if (route.startsWith('/git/ref/heads/')) {
      const name = decodeURIComponent(route.slice('/git/ref/heads/'.length));
      return answer({ ref: ref(name), object: { type: 'commit', sha: head(name) } });
    }
    if (route.startsWith('/compare/')) {
      const [left, right] = decodeURIComponent(route.slice('/compare/'.length)).split('...');
      const resolve = value => /^[a-f0-9]{40}$/.test(value) ? value : head(value);
      const base = resolve(left);
      const tip = resolve(right);
      const common = git('merge-base', base, tip);
      const behind = Number(git('rev-list', '--count', tip + '..' + base));
      const ahead = Number(git('rev-list', '--count', base + '..' + tip));
      if (flag('--jq')?.includes('behind_by')) return answer(String(behind));
      if (remote.reportAhead && flag('--jq') === '.ahead_by') return answer(String(ahead));
      return answer({ status: base === tip ? 'identical' : common === base ? 'ahead' : common === tip ? 'behind' : 'diverged',
        merge_base_commit: { sha: common }, base_commit: { sha: base }, ahead_by: ahead, behind_by: behind });
    }
    const match = /^\/pulls\/(\d+)(?:\/(.*))?$/.exec(route);
    if (match && remote.prs[match[1]]) {
      const row = remote.prs[match[1]];
      if (remote.unreadable && !match[2]) process.exit(1);
      if (match[2] === 'requested_reviewers') {
        if (args.includes('POST')) {
          row.reviewers ??= [];
          if (!row.reviewers.length) row.reviewers.push({ login: 'copilot-pull-request-reviewer[bot]' });
          record('reviewer', row);
          save();
        }
        return answer({ users: row.reviewers || [] });
      }
      if (match[2] === 'files') return answer([[{ filename: row.head.ref === 'ticket/successor' ? 'successor.txt' : 'parent.txt' }]]);
      if (match[2] === 'reviews') return answer(args.includes('--slurp') ? [[]] : []);
      if (!match[2]) {
        const graph = process.env.SHIPYARD_PILOT_RETARGET_GRAPH;
        if (graph && row.number === 10) {
          const store = JSON.parse(fs.readFileSync(path.join(graph, 'runs', 'runs.json'), 'utf8'));
          const handoff = Object.values(store.epics).find(epic => String(epic.identity.phase) === '55')
            ?.checkpoint.handoff['T-55-01'];
          if (handoff?.landingOid && handoff.children['T-55-02']?.status === 'pending') {
            process.kill(process.ppid, 'SIGKILL');
            return;
          }
        }
        return answer(restPr(row));
      }
    }
    if (route === '/pulls' || route.startsWith('/pulls?')) {
      if (remote.unreadable) process.exit(1);
      const query = new URLSearchParams(route.split('?')[1]);
      const name = query.get('head')?.split(':').at(-1);
      const listed = rows.filter(row => (!name || row.head.ref === name)
        && (query.get('state') !== 'open' || row.state === 'open'));
      if (flag('--jq')?.endsWith(' | @json')) {
        // gh emits one JSON array per page when --jq serializes the page.
        return answer(listed.map(row => {
          const { number, state, title, head, body } = row;
          const base = visibleBase(row);
          return { number, state, title, head: { ref: head.ref, repo: head.repo },
            base: { ref: base.ref, repo: base.repo }, body: (body ?? '').split('\n').filter(line =>
              ['Ticket: ', '<!-- publication:', '<!-- integration-publication:'].some(prefix => line.startsWith(prefix))).join('\n') };
        }));
      }
      const page = listed.map(restPr);
      return answer(args.includes('--slurp') ? [page] : page);
    }
    const comments = /^\/issues\/(\d+)\/comments$/.exec(route);
    if (comments) {
      const rows = remote.prs[comments[1]]?.comments || [];
      return answer(args.includes('--slurp') ? [rows] : rows);
    }
    if (route === '/labels') return answer([remote.labels || []]);
    if (route.startsWith('/rules/') || route.endsWith('/statuses')) {
      return answer(args.includes('--slurp') ? [[]] : []);
    }
    if (route.startsWith('/branches/')) return answer({ protected: false });
  }
  event({ kind: 'unexpected', argv: args });
  process.stderr.write('Unmodelled fixture gh operation: ' + args.join(' '));
  process.exitCode = 74;
}

function fixture(t, tracked, {
  scripts = SOURCE, parent = false, child = false, carrier = false, diamond = false,
  final = false, jira = true, gsd = false, runtime = 'codex', max = 4, historical = false,
  foreign = false, legacy = false, neighbor = false, separateB = false,
} = {}) {
  const area = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'shipyard-epic-restart-phase55-')));
  const running = new Set();
  t.after(async () => {
    for (const run of running) {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
      await run.done;
    }
    fs.rmSync(area, { recursive: true, force: true });
  });
  t.mock.method(os, 'userInfo', () => ({ homedir: area }));
  t.mock.method(os, 'homedir', () => area);
  const dir = path.join(area, 'repository');
  const board = path.join(area, 'board');
  const competing = path.join(area, 'competing');
  const graph = path.join(board, '.planning', 'graph');
  const foreignGraph = path.join(competing, '.planning', 'graph');
  const bare = path.join(area, 'remote.git');
  const bin = path.join(area, 'bin');
  const remoteFile = path.join(area, 'remote.json');
  const preload = path.join(area, 'preload.cjs');
  const gitConfig = path.join(area, 'gitconfig');
  const env = {
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    LANG: 'C', HOME: area, TMPDIR: area,
    GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file:ssh',
    GIT_TERMINAL_PROMPT: '0', GIT_SSH_VARIANT: 'ssh', GIT_SSH: path.join(bin, 'offline-ssh'),
    [AREA]: area, NODE_OPTIONS: '--require=' + preload,
    SHIPYARD_RUNTIME: runtime, SHIPYARD_GRAPH_DIR: foreignGraph,
    SHIPYARD_WORKTREE_ROOT: path.join(area, 'worktrees'),
    SHIPYARD_CAPACITY_STORE: path.join(area, 'capacity'),
    SHIPYARD_CAPACITY_PROVIDER: runtime === 'claude' ? 'anthropic' : 'openai',
    SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'phase55-fixture',
  };
  write(gitConfig, '[user]\nname = Shipyard fixture\nemail = shipyard@example.invalid\n[commit]\ngpgsign = false\n');
  write(preload, [
    'const os = require("node:os");',
    'os.userInfo = () => ({ homedir: process.env.SHIPYARD_PILOT_DIR });',
    'os.homedir = () => process.env.SHIPYARD_PILOT_DIR;',
    'const entry = process.argv[1];',
    'if (entry?.endsWith("/sentinel.cjs") && process.argv[2] === "merge") {',
    '  require("node:fs").writeFileSync(process.env.SHIPYARD_PILOT_DIR + "/sentinel.pid", String(process.pid));',
    '}',
    'if (entry && /(?:state|gsd)-sync\\.cjs$/.test(entry)) {',
    '  const fs = require("node:fs");',
    '  fs.appendFileSync(process.env.SHIPYARD_PILOT_DIR + "/projection.log", JSON.stringify({ entry, cwd: process.cwd(), argv: process.argv.slice(2) }) + "\\n");',
    '}',
    'if (process.env.SHIPYARD_PILOT_FIXED_CLOCK) Date.now = () => Number(process.env.SHIPYARD_PILOT_FIXED_CLOCK);',
    'if (process.env.SHIPYARD_PILOT_CUT === "repair-push" && entry?.endsWith("/base-merge.cjs") && process.argv.at(-1) === "publish") {',
    '  require("node:fs").writeFileSync(process.env.SHIPYARD_PILOT_DIR + "/repair.pid", String(process.pid));',
    '}',
    'if (process.env.SHIPYARD_PILOT_CUT === "local-claim") {',
    '  const fs = require("node:fs");',
    '  const rename = fs.renameSync;',
    '  fs.renameSync = (from, to) => {',
    '    if (String(to).endsWith("/runs/runs.json")) {',
    '      const next = JSON.parse(fs.readFileSync(from, "utf8"));',
    '      const claimed = Object.values(next.epics).some(epic => Object.values(epic.checkpoint.recovery.admission?.attempts || {}).some(attempt => attempt.status === "claimed"));',
    '      if (claimed) process.kill(process.pid, "SIGKILL");',
    '    }',
    '    return rename(from, to);',
    '  };',
    '}',
    '',
  ].join('\n'));
  write(path.join(bin, 'gh'), '#!' + process.execPath + '\n(' + fakeGh.toString() + ')();\n', 0o755);
  write(env.GIT_SSH, [
    '#!/bin/sh', 'for last do :; done',
    'case "$last" in',
    'git-upload-pack*) exec git upload-pack "$SHIPYARD_PILOT_DIR/remote.git" ;;',
    'git-receive-pack*)',
    '  printf "%s\\n" receive >> "$SHIPYARD_PILOT_DIR/push.log"',
    '  git receive-pack "$SHIPYARD_PILOT_DIR/remote.git" || exit $?',
    '  if [ "$SHIPYARD_PILOT_CUT" = repair-push ]; then',
    '    IFS= read -r pid < "$SHIPYARD_PILOT_DIR/repair.pid" || [ -n "$pid" ] || exit 78',
    '    kill -KILL "$pid"',
    '  fi ;;',
    '*) exit 75 ;;', 'esac', '',
  ].join('\n'), 0o755);
  for (const cli of ['curl', 'wget', 'npm', 'npx']) write(path.join(bin, cli), '#!/bin/sh\nexit 76\n', 0o755);
  fs.mkdirSync(dir);
  const gitAt = (cwd, ...argv) => {
    const result = spawnSync('git', argv, { cwd, env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 0, 'git ' + argv.join(' ') + '\n' + description(result));
    return result.stdout.trim();
  };
  const git = (...argv) => gitAt(dir, ...argv);
  const remoteGit = (...argv) => git('--git-dir=' + bare, ...argv);
  git('init', '-q', '--initial-branch=main', '--object-format=sha1', '--template=');
  remoteGit('init', '--bare', '-q', '--initial-branch=main', '--object-format=sha1', '--template=');
  write(path.join(dir, '.gitignore'), tracked ? '.planning/graph/delivery-*\n.planning/graph/runs/\n.shipyard-*\n' : '.planning/\n.shipyard-*\n');
  write(path.join(dir, 'plugins/delivery-pipeline/.claude-plugin/plugin.json'), { name: 'shipyard' });
  git('add', '.gitignore', 'plugins');
  git('commit', '-qm', 'Fixture integration');
  const oid = git('rev-parse', 'HEAD');
  const commit = (base, filename, content, message = filename + ' fixture') => {
    const index = path.join(area, 'commit-index');
    const step = (argv, input) => {
      const result = spawnSync('git', argv, { cwd: dir, env: { ...env, GIT_INDEX_FILE: index },
        input, encoding: 'utf8', timeout: 10_000 });
      assert.equal(result.status, 0, description(result));
      return result.stdout.trim();
    };
    step(['read-tree', base]);
    const blob = step(['hash-object', '-w', '--stdin'], content);
    step(['update-index', '--add', '--cacheinfo', '100644', blob, filename]);
    return step(['commit-tree', step(['write-tree']), '-p', base, '-m', message]);
  };
  const carrierOid = carrier ? commit(oid, 'carrier.txt', 'carrier\n') : oid;
  const source = commit(carrierOid, 'parent.txt', 'parent\n');
  const landing = commit(carrierOid, 'parent.txt', 'parent\n', 'Squash parent');
  const childOid = commit(source, 'successor.txt', 'successor\n');
  const diamondOid = diamond ? commit(oid, 'other-parent.txt', 'other parent\n') : null;
  const neighborOid = neighbor ? commit(oid, 'neighbor.txt', 'neighbor\n') : null;
  const neighborLanding = neighbor ? commit(oid, 'neighbor.txt', 'neighbor\n', 'Squash neighbor') : null;
  const refs = { main: oid, [EPIC_A]: oid, [EPIC_B]: oid, 'fixture/landing': landing };
  const liveParent = historical ? RENAMED : BRANCH[A];
  if (parent) refs[liveParent] = source;
  if (child) refs[BRANCH[NEXT]] = childOid;
  if (carrier) refs[BRANCH[CARRIER]] = carrierOid;
  if (diamond) refs['ticket/other-parent'] = diamondOid;
  if (neighbor) {
    refs[BRANCH[B]] = neighborOid;
    refs['fixture/neighbor-landing'] = neighborLanding;
  }
  for (const [ref, head] of Object.entries(refs)) if (ref !== 'main') git('branch', ref, head);
  git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', ...Object.keys(refs));
  git('remote', 'set-url', 'origin', 'git@github.com:' + REPO + '.git');
  git('worktree', 'add', '-qb', 'planning/a', board);
  git('worktree', 'add', '-qb', 'planning/b', competing);
  const execution = foreign ? path.join(area, 'execution') : board;
  if (foreign) {
    git('clone', '-q', '--template=', bare, execution);
    gitAt(execution, 'remote', 'set-url', 'origin', 'git@github.com:' + REPO + '.git');
    git('remote', 'set-url', 'origin', 'git@github.com:fixture/planning.git');
  }

  const row = (id, phase, branch, epic, dependencies = [], primary = null) => ({
    phase: String(phase), title: id, branch, epic, pr_base: primary ? BRANCH[primary] : epic,
    primary_parent: primary, depends_on: dependencies, files: [branch.split('/').at(-1) + '.txt'],
    plan: '.planning/phases/' + phase + '-pilot/' + id.slice(2) + '-PLAN.md',
    risk: 'low', human_checkpoint: false,
    ...(id === NEXT ? { files: ['successor.txt'] } : {}),
    ...(jira ? { jira: 'DEMO-' + id.replace(/\D/g, '') } : {}),
    ...(foreign ? { repo: REPO } : {}),
  });
  const extra = 'T-55-05';
  const tickets = {
    [A]: row(A, 55, BRANCH[A], EPIC_A, carrier ? [CARRIER] : [], carrier ? CARRIER : null),
    ...(!final ? {
      [NEXT]: row(NEXT, 55, BRANCH[NEXT], EPIC_A, [A, ...(diamond ? [extra] : [])], A),
      [PARK]: row(PARK, 55, BRANCH[PARK], EPIC_A),
    } : {}),
    ...(carrier ? { [CARRIER]: row(CARRIER, 55, BRANCH[CARRIER], EPIC_A) } : {}),
    ...(diamond ? { [extra]: row(extra, 55, 'ticket/other-parent', EPIC_A) } : {}),
    [B]: row(B, 56, BRANCH[B], EPIC_B, legacy || separateB ? [] : [A]),
  };
  const repos = [foreign ? REPO : null];
  const epics = { 55: { branch: EPIC_A, base: 'main', repos }, 56: { branch: EPIC_B, base: 'main', repos } };
  const config = { git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: gsd },
    pipeline: { integration_mode: 'epic-stacked', auto_merge: 'epic', max_concurrent_agents: max,
      ...(foreign ? { repos: { [REPO]: execution } } : {}),
      ...(jira ? { jira_todo_statuses: 'To Do' } : {}) } };
  const plan = id => path.join(board, tickets[id].plan);
  const planText = id => [
    '---', 'phase: "' + tickets[id].phase + '"', 'plan: "' + id.slice(-2) + '"', 'type: execute',
    'title: Fixture ' + id, 'files_modified: [' + tickets[id].files.join(', ') + ']',
    'delivery:', '  ticket: ' + id, '  risk: low', '---', '', '# Fixture ' + id, '',
    '## Acceptance criteria', '', '- Verify bound delivery.', '', '## Verification commands', '',
    '- `node --version`', '',
  ].join('\n');
  for (const id of Object.keys(tickets)) write(plan(id), planText(id));
  if (gsd) {
    write(path.join(board, '.planning', 'PROJECT.md'), '# Pilot project\n\n## Core Value\nIndependent delivery\n');
    write(path.join(board, '.planning', 'ROADMAP.md'), '# Pilot roadmap\n\n## Phases\n\n### Phase 55: A\n\n### Phase 56: B\n');
  }
  write(path.join(board, '.planning/architecture/ADR-014-native.md'), '# ADR-014\n\nUse the configured native dispatch policy.\n');
  write(path.join(board, '.planning/config.json'), config);
  write(path.join(graph, 'tickets.json'), { tickets, epics });
  if (tracked) gitAt(board, 'add', '.planning');
  if (tracked) gitAt(board, 'commit', '-qm', 'Track the bound graph and plans');
  assert.equal(Boolean(gitAt(board, 'ls-files', '.planning/graph/tickets.json')), tracked);
  write(path.join(competing, '.planning/config.json'), config);
  write(path.join(foreignGraph, 'tickets.json'), { tickets: {
    [B]: separateB ? tickets[B] : { ...tickets[B], branch: 'ticket/competing', depends_on: [] },
  }, epics });
  if (separateB) {
    write(path.join(competing, tickets[B].plan), planText(B));
    if (tracked) {
      gitAt(competing, 'add', '.planning');
      gitAt(competing, 'commit', '-qm', 'Track the second approved graph');
    }
  }

  const ref = (name, sha) => ({ ref: name, sha, repo: { full_name: REPO } });
  const pull = (id, number, name, sha, base, baseOid) => ({
    number, state: 'open', merged: false, draft: false, head: ref(name, sha), base: ref(base, baseOid),
    title: id + ' fixture', body: 'Ticket: ' + id, html_url: 'https://github.com/' + REPO + '/pull/' + number,
    comments: [],
  });
  write(remoteFile, { prs: {
    ...(parent ? { 9: pull(A, 9, liveParent, source, carrier ? BRANCH[CARRIER] : EPIC_A, carrierOid) } : {}),
    ...(child ? { 10: pull(NEXT, 10, BRANCH[NEXT], childOid, liveParent, source) } : {}),
    ...(carrier ? { 8: pull(CARRIER, 8, BRANCH[CARRIER], carrierOid, EPIC_A, oid) } : {}),
    ...(diamond ? { 7: pull(extra, 7, 'ticket/other-parent', diamondOid, EPIC_A, oid) } : {}),
    ...(neighbor ? { 19: pull(B, 19, BRANCH[B], neighborOid, EPIC_B, oid) } : {}),
  }, landing, ...(neighbor ? { landings: { 19: neighborLanding } } : {}) });
  const mod = name => require(path.join(scripts, name + '.cjs'));
  let beforeRename;
  if (historical) {
    const graphFile = path.join(graph, 'tickets.json');
    write(graphFile, { tickets: { ...tickets, [A]: { ...tickets[A], branch: liveParent } }, epics });
    const result = spawnSync(process.execPath, [path.join(scripts, 'state-sync.cjs'), '--graph', graph], {
      cwd: competing, env, encoding: 'utf8', timeout: 45_000,
    });
    assert.equal(result.status, 0, description(result));
    beforeRename = json(path.join(graph, 'delivery-state.json'))[A];
    assert.equal(beforeRename.pr, 9);
    write(graphFile, { tickets, epics });
  }
  const { bindEpic, createRunController } = mod('run-controller');
  const scope = bindEpic({ graphDir: graph, phase: 55 });
  const scopeB = bindEpic({ graphDir: separateB ? foreignGraph : graph, phase: 56 });
  const controller = createRunController({ leaseTtlMs: 180_000 });
  const current = controller.beginEpic(scope);
  const b = legacy ? null : controller.beginEpic(scopeB);
  const guard = mod('lock').transitionGitGuard(execution, facts => ({
    ...facts, intakeClosed: true, inventoryComplete: true, processes: [],
  }));
  assert.equal(guard.mode, 'active');
  if (!final) controller.updateEpic(current.binding, cp => { cp.parks[PARK] = { reason: 'pilot-owned park' }; });
  const bindings = { a: current.binding, b: b?.binding };
  const boundEnv = (binding = bindings.a, extraEnv) => ({
    ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding), ...extraEnv,
  });
  const opt = (binding = bindings.a, extras = {}) => ({ cwd: board, env: boundEnv(binding), ...extras });
  const argv = (name, args) => [path.join(scripts, name + '.cjs'), ...args];
  const cli = (name, args, { cwd = competing, binding = bindings.a, env: extraEnv, input } = {}) => (
    spawnSync(process.execPath, argv(name, args), { cwd, env: boundEnv(binding, extraEnv), encoding: 'utf8', timeout: 45_000, input })
  );
  const shell = (name, args, { cwd = board, binding = bindings.a, env: extraEnv } = {}) => (
    spawnSync('/bin/bash', [path.join(scripts, name + '.sh'), ...args], {
      cwd, env: boundEnv(binding, extraEnv), encoding: 'utf8', timeout: 45_000,
    })
  );
  const start = (name, args, { cwd = competing, binding = bindings.a, env: extraEnv } = {}) => {
    const child = spawn(process.execPath, argv(name, args), { cwd, env: boundEnv(binding, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { stdout: '', stderr: '', child };
    child.stdout.on('data', chunk => { run.stdout += chunk; });
    child.stderr.on('data', chunk => { run.stderr += chunk; });
    running.add(run);
    run.done = once(child, 'close').then(([status, signal]) => {
      running.delete(run);
      return Object.assign(run, { status, signal });
    });
    return run;
  };
  const flags = (binding = bindings.a, root = graph) => ['--graph', root, '--epic-binding', JSON.stringify(binding)];
  const sync = (binding = bindings.a, options = {}) => {
    const result = cli('state-sync', flags(binding), { binding, ...options });
    assert.equal(result.status, 0, description(result));
    return result;
  };
  const dispatch = (args, options) => cli('deliver-dispatch', [...args, '--graph-dir', graph], options);
  const sentinel = (args, options = {}) => cli('sentinel', [...args, ...flags(options.binding), '--json'], options);
  const modify = edit => { const remote = json(remoteFile); edit(remote); write(remoteFile, remote); };
  const land = () => {
    const base = json(remoteFile).prs[9].base.ref;
    remoteGit('update-ref', 'refs/heads/' + base, landing);
    modify(r => {
      Object.assign(r.prs[9], { state: 'closed', merged: true, merge_commit_sha: landing, merged_at: new Date().toISOString() });
      for (const carrier of Object.values(r.prs).filter(row => row.state === 'open' && row.head.ref === base)) {
        carrier.head.sha = landing;
      }
    });
  };
  const track = branch => gitAt(execution, 'fetch', '-q', 'origin', 'refs/heads/' + branch + ':refs/remotes/origin/' + branch);
  const adopt = (ticket, number, sha = oid) => {
    const row = tickets[ticket];
    remoteGit('update-ref', 'refs/heads/' + row.branch, sha);
    modify(r => { r.prs[number] = pull(ticket, number, row.branch, sha, row.epic, oid); });
  };
  return {
    area, dir, board, competing, execution, graph, foreignGraph, scripts, env, boundEnv, opt, git, gitAt, remoteGit, mod,
    bindings, controller, scope, scopeB, sync, cli, shell, start, flags, dispatch, sentinel, modify, land, plan, beforeRename,
    tickets, epics, oid, landing, source, childOid, diamondOid, bare, guard, track, adopt,
    remote: () => json(remoteFile), events: () => lines(path.join(area, 'remote.log')),
    projection: () => lines(path.join(area, 'projection.log')),
    ledger: () => mod('pr-ledger').readLedger(graph).entries,
    snapshot: () => mod('wait-events').readPublished({ graphDir: graph }),
    owner: (binding = bindings.a) => mod('run-store').createGraphRunStore(binding.graph_dir)
      .read().epics[mod('run-store').epicKey(binding)],
  };
}

async function barrier(file, run) {
  for (let i = 0; i < 500; i++) {
    if (fs.existsSync(file)) return;
    if (run.child.exitCode !== null || run.child.signalCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Fixture did not reach ' + file + '\n' + description(run));
}

function trackerRead(f, challenge, reads, assignee = null) {
  assert.equal(challenge.tracker_required, true);
  const issue = { fields: { status: { name: 'To Do' }, assignee } };
  const reply = output(f.cli('epic-restart', ['tracker-decode'], { input: JSON.stringify(issue) }));
  reads.push([challenge.jira_key, challenge.stage, challenge.challenge]);
  return reply;
}

function trackerRecord(f, ticket, challenge, reply) {
  return f.dispatch(['record-tracker', ticket, '--claim', challenge.claim, '--challenge', challenge.challenge,
    '--status', reply.status, '--assignee', reply.assignee]);
}

function challenge(f, ticket, stage, claim) {
  return output(f.dispatch(['tracker-challenge', ticket, '--stage', stage, ...(claim ? ['--claim', claim] : [])]));
}

function prepare(f, ticket, claim, runtime = f.env.SHIPYARD_RUNTIME, options) {
  return f.cli('epic-restart', ['prepare', '--graph', f.graph, '--phase', String(f.tickets[ticket].phase),
    '--ticket', ticket, '--claim', claim, '--runtime', runtime], options);
}

function armStop(f, binding, session) {
  const result = f.cli('stop-gate-arm', ['arm', '--session-id', session, '--graph-dir', f.graph,
    '--epic-binding', JSON.stringify(binding)], { binding, env: { SHIPYARD_GRAPH_DIR: f.graph } });
  assert.equal(result.status, 0, description(result));
  const stop = f.cli('stop-gate', [], { binding, env: { SHIPYARD_GRAPH_DIR: undefined, SHIPYARD_EPIC_BINDING: undefined },
    input: JSON.stringify({ session_id: session, cwd: f.competing, hook_event_name: 'Stop' }) });
  assert.equal(stop.status, 0, description(stop));
  return stop.stdout.trim() ? JSON.parse(stop.stdout) : null;
}

module.exports = { fixture, write, json, lines, hash, output, description, hold, armStop, A, B, NEXT, PARK, CARRIER, BRANCH, RENAMED, EPIC_A, EPIC_B, REPO, SOURCE, challenge, prepare };

function merge(f, options) {
  const result = output(f.sentinel(['merge', A], options)).results[0];
  assert.equal(result.pr, 9);
  return result;
}

function verifiedHandoff(f, target, branch, intent) {
  const proof = f.owner().checkpoint.handoff[A];
  assert.equal(proof.status, 'verified');
  assert.equal(proof.repository, REPO);
  assert.equal(proof.epic, EPIC_A);
  assert.deepEqual(proof.parent, { ticket: A, number: 9, branch, headOid: f.source });
  assert.equal(proof.landingOid, f.landing);
  assert.notEqual(proof.landingOid, proof.parent.headOid);
  assert.equal(proof.target, target);
  assert.equal(proof.targetRef, 'refs/remotes/origin/' + target);
  assert.equal(proof.targetOid, f.remoteGit('rev-parse', target));
  if (intent) assert.equal(proof.intentId, intent);
  return proof;
}

function attempt(f, claim, binding = f.bindings.a) {
  return f.owner(binding).checkpoint.recovery.admission?.attempts[claim];
}

function grant(f, ticket, reads = [], stage = 'claim', claim) {
  const request = challenge(f, ticket, stage, claim);
  if (request.tracker_required) {
    assert.equal(output(trackerRecord(f, ticket, request, trackerRead(f, request, reads))).eligible, true);
  }
  return request;
}

function confirmedSetup(f, ticket, claim, reads = []) {
  grant(f, ticket, reads, 'setup', claim);
  const setup = output(f.dispatch(['confirm-setup', ticket, '--claim', claim]));
  assert.equal(setup.status, 'prepared');
  return grant(f, ticket, reads, 'native', claim);
}

function expiryTakeover(f, scope = f.scope, binding = f.bindings.a) {
  const { createGraphRunStore, epicKey } = f.mod('run-store');
  createGraphRunStore(binding.graph_dir).transact(facts => {
    const owner = facts.epics[epicKey(binding)].owner;
    owner.expires_at = Date.now() - 1;
    owner.acquired_at = owner.heartbeat_at = owner.expires_at - 1;
  });
  const result = f.mod('run-controller').createRunController({ leaseTtlMs: 180_000, reconcileEpic: ({ owner }) => ({
    lease_id: owner.lease_id, epoch: owner.epoch, owner_quiescent: true, local_effects_accounted: true,
    evidence: { fixture: 'the old fixture writer has exited' },
  }) }).beginEpic(scope);
  assert.equal(result.binding.epoch, binding.epoch + 1);
  assert.notEqual(result.binding.lease_id, binding.lease_id);
  return result.binding;
}

function ageDeadLocks(f, pid) {
  assert.equal(f.mod('run-controller').effectProcessPresent(pid), false);
  const dirs = [f.mod('lock').lockDirFor(f.board), path.join(f.graph, 'runs', '.locks')];
  for (const dir of dirs.filter(file => fs.existsSync(file))) {
    for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.lock'))) {
      const ownerFile = path.join(dir, name, 'owner.json');
      if (!fs.existsSync(ownerFile)) continue;
      const owner = json(ownerFile);
      if (owner.pid === pid) write(ownerFile, { ...owner, at: new Date(Date.now() - 15 * 60_000).toISOString() });
    }
  }
}

function assertHeldLaunch(f, ticket, claim, worktree, code, options = {}) {
  const result = f.dispatch(['launch', '--ticket', ticket, '--role', 'executor', '--runtime', f.env.SHIPYARD_RUNTIME,
    ...(claim ? ['--claim', claim] : [])], { cwd: worktree, ...options });
  hold(result, code);
}

function countEffects(f, expected) {
  assert.deepEqual(f.events().filter(row => row.kind !== 'unexpected').map(row => [row.kind, row.pr]), expected);
  assert.deepEqual(f.events().filter(row => row.kind === 'unexpected'), []);
}

function assertProjection(f, spans = f.projection()) {
  assert.ok(spans.some(row => row.entry === path.join(f.scripts, 'state-sync.cjs')));
  assert.ok(spans.some(row => row.entry === path.join(f.scripts, 'gsd-sync.cjs')));
  for (const row of spans) assert.equal(row.argv[row.argv.indexOf('--graph') + 1], f.graph, JSON.stringify(row));
  assert.equal(fs.existsSync(path.join(f.foreignGraph, 'delivery-state-meta.json')), false);
  assert.equal(fs.existsSync(path.join(f.competing, '.planning', 'ROADMAP.md')), false);
}

function assertHandoffHold(f) {
  const front = output(f.dispatch(['epic-front']));
  assert.equal(front.kind, 'wait');
  assert.deepEqual(front.tracker_candidates, []);
  hold(f.dispatch(['tracker-challenge', NEXT, '--stage', 'claim']), /NOT_ACTIONABLE/);
  assert.deepEqual(output(f.dispatch(['epic-front'], { binding: f.bindings.b })).tracker_candidates, [B]);
}

function assertNoSuccessorSetup(f, request) {
  const pending = attempt(f, request.claim);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.reserving, undefined);
  assert.equal(pending.tracker.nonce, request.challenge);
  assert.equal(pending.tracker.state, 'confirmed');
  const shared = f.mod('run-store').createRepositoryEffectStore().read();
  assert.equal(Object.values(shared.intents).some(entry => entry.intent_id === request.claim), false);
  assert.equal(fs.existsSync(path.join(f.env.SHIPYARD_WORKTREE_ROOT, NEXT)), false);
}

if (require.main === module) for (const tracked of [true, false]) {
  const layout = tracked ? 'tracked' : 'ignored';
  const pilot = (row, variant, body) => test('pilot ' + row + ' ' + layout + ' | ' + variant, { timeout: 90_000 }, body);

  pilot(1, 'queued merge refuses successor preparation even with current tracker eligibility', t => {
    const f = fixture(t, tracked, { parent: true });
    f.track(BRANCH[A]);
    f.sync();
    const reads = [];
    const request = grant(f, NEXT, reads);
    const before = f.snapshot().metadata.generation_identity;
    f.modify(remote => { remote.mergeFault = 'queued'; });
    assert.equal(merge(f).merged, false);
    const queued = f.owner().checkpoint.handoff[A];
    assert.equal(queued.status, 'submitted');
    assert.equal(queued.submission, 'queued');
    assert.equal(f.snapshot().metadata.generation_identity, before);
    assert.equal(f.snapshot().state[A].status, 'pr-open');
    assertHandoffHold(f);
    hold(prepare(f, NEXT, request.claim), /NOT_ACTIONABLE/);
    assertNoSuccessorSetup(f, request);
    assert.deepEqual(reads, [[request.jira_key, 'claim', request.challenge]]);
    f.sync();
    assertHandoffHold(f);
    assert.deepEqual(f.owner().checkpoint.handoff[A], queued);
    countEffects(f, [['merge', 9]]);
  });

  pilot(1, 'a merge queued during the live base read fences the final claim', async t => {
    const f = fixture(t, tracked, { parent: true });
    f.track(BRANCH[A]);
    f.sync();
    const reads = [];
    const request = grant(f, NEXT, reads);
    f.modify(remote => { remote.pause = 'claim-base'; remote.mergeFault = 'queued'; });
    const run = f.start('epic-restart', ['prepare', '--graph', f.graph, '--phase', '55', '--ticket', NEXT,
      '--claim', request.claim, '--runtime', f.env.SHIPYARD_RUNTIME], { env: { SHIPYARD_PILOT_PAUSE: 'claim-base' } });
    await barrier(path.join(f.area, 'claim-base.entered'), run);
    assert.equal(merge(f).merged, false);
    const queued = f.owner().checkpoint.handoff[A];
    assert.equal(queued.status, 'submitted');
    assert.equal(f.snapshot().state[A].status, 'pr-open');
    write(path.join(f.area, 'claim-base.release'), '');
    hold(await run.done, /CANDIDATE_CHANGED/);
    assertHandoffHold(f);
    assertNoSuccessorSetup(f, request);
    assert.deepEqual(reads, [[request.jira_key, 'claim', request.challenge]]);
    assert.deepEqual(f.owner().checkpoint.handoff[A], queued);
    countEffects(f, [['merge', 9]]);
  });

  pilot(1, 'bound waiter refreshes a reconciled queued landing before tracker-backed preparation', t => {
    const f = fixture(t, tracked, { parent: true, gsd: true });
    f.sync();
    f.modify(remote => { remote.mergeFault = 'queued'; });
    assert.equal(merge(f).merged, false);
    const queued = f.owner().checkpoint.handoff[A];
    assert.equal(queued.status, 'submitted');
    assert.equal(queued.submission, 'queued');
    assert.equal(queued.parent.headOid, f.source);
    assert.equal(queued.landingOid, undefined);
    const start = f.projection().length;
    f.land();
    assert.equal(merge(f).merged, true);
    assertHandoffHold(f);
    const waited = f.cli('ci-wait', [...f.flags(), '--timeout', '15', '--interval', '1', '--json']);
    const wake = output(waited);
    assert.equal(wake.interrupted, true);
    assert.match(wake.reason, /bound epic publication changed/);
    assert.equal(wake.poll_cost.reconciliations.restart, 1);
    assert.equal(wake.poll_cost.incomplete_refreshes, 0);
    assertProjection(f, f.projection().slice(start));
    assert.equal(f.snapshot().state[A].merge_sha, f.landing);
    const proof = verifiedHandoff(f, EPIC_A, BRANCH[A], queued.intentId);
    assert.equal(proof.childBases[NEXT], EPIC_A);
    const front = output(f.dispatch(['epic-front']));
    assert.deepEqual(front.tracker_candidates, [NEXT]);
    const reads = [];
    const claim = grant(f, NEXT, reads);
    f.track(EPIC_A);
    const setup = output(prepare(f, NEXT, claim.claim));
    assert.equal(setup.base.oid, f.landing);
    assert.equal(setup.base.handoff_digest, f.mod('run-store').digest(proof));
    assert.equal(attempt(f, claim.claim).fingerprint.length, 64);
    assert.equal(reads.length, 1);
    countEffects(f, [['merge', 9]]);
  });

  pilot(1, 'an older sync exits zero and cannot overwrite or authorize from the newer publication', async t => {
    const f = fixture(t, tracked, { parent: true });
    f.sync();
    f.modify(remote => { remote.pause = 'stale-sync'; remote.mergeFault = 'queued'; });
    assert.equal(merge(f).merged, false);
    const older = f.start('state-sync', f.flags(), { env: {
      SHIPYARD_PILOT_PAUSE: 'stale-sync', SHIPYARD_STATE_OBSERVED_AT: new Date(Date.now() - 60_000).toISOString(),
    } });
    await barrier(path.join(f.area, 'stale-sync.entered'), older);
    f.land();
    f.sync(f.bindings.b);
    const snapshot = f.snapshot();
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.state[A].status, 'merged');
    assert.equal(snapshot.state[A].merge_sha, f.landing);
    assert.equal(snapshot.state[A].head_sha, f.source);
    write(path.join(f.area, 'stale-sync.release'), '');
    assert.equal((await older.done).status, 0, description(older));
    assert.match(older.stdout, /kept the newer one/);
    assert.deepEqual(f.snapshot(), snapshot);
    assert.equal(f.owner().checkpoint.handoff[A].status, 'submitted');
    f.track(EPIC_A);
    assertHandoffHold(f);
    countEffects(f, [['merge', 9]]);
  });

  for (const variant of ['unchanged A', 'A changes and reverts', 'publication resets']) {
    pilot(2, variant + ' across three B publications and one Jira observation', t => {
      const f = fixture(t, tracked, { parent: true });
      f.sync();
      assert.equal(merge(f).merged, true);
      f.sync();
      f.track(EPIC_A);
      const checkpoint = structuredClone(f.owner().checkpoint.parks);
      const now = String(Date.now());
      const env = { SHIPYARD_PILOT_FIXED_CLOCK: now };
      const publicationEnv = { SHIPYARD_STATE_OBSERVED_AT: new Date(Number(now)).toISOString() };
      const publishB = () => f.sync(f.bindings.b, { env: publicationEnv });
      const request = output(f.dispatch(['tracker-challenge', NEXT, '--stage', 'claim'], { env }));
      const reads = [];
      const reply = trackerRead(f, request, reads);
      const before = f.snapshot();
      assert.equal(before.state[A].matched_by, 'previous-open');
      for (let generation = 1; generation <= 3; generation++) {
        f.controller.updateEpic(f.bindings.b, cp => {
          cp.parks[B] = { reason: 'B-owned park revision ' + generation };
        });
        fs.appendFileSync(f.plan(B), '\nB publication ' + generation + '\n');
        publishB();
      }
      const afterB = f.snapshot();
      assert.equal(afterB.metadata.generation, before.metadata.generation + 3);
      assert.equal(afterB.metadata.observed_at, publicationEnv.SHIPYARD_STATE_OBSERVED_AT);
      assert.equal(afterB.state[A].matched_by, 'recorded');
      assert.deepEqual(afterB.state[A].pr_binding, before.state[A].pr_binding);
      assert.deepEqual(afterB.observation.admission.candidates[NEXT], before.observation.admission.candidates[NEXT]);
      if (variant === 'A changes and reverts') {
        const original = fs.readFileSync(f.plan(NEXT), 'utf8');
        fs.appendFileSync(f.plan(NEXT), '\nChanged A facts\n');
        publishB();
        write(f.plan(NEXT), original);
        publishB();
      }
      if (variant === 'publication resets') {
        const interrupted = f.cli('state-sync', f.flags(f.bindings.b), {
          binding: f.bindings.b, env: { ...publicationEnv, SHIPYARD_STATE_SYNC_FAIL_AFTER: 'anchor' },
        });
        assert.notEqual(interrupted.status, 0, description(interrupted));
        publishB();
      }
      const result = f.dispatch(['record-tracker', NEXT, '--claim', request.claim, '--challenge', request.challenge,
        '--status', reply.status, '--assignee', reply.assignee], { env });
      if (variant === 'unchanged A') {
        assert.equal(output(result).eligible, true);
        const prepared = output(prepare(f, NEXT, request.claim, f.env.SHIPYARD_RUNTIME, { env }));
        const durable = attempt(f, request.claim);
        assert.equal(durable.tracker.nonce, request.challenge);
        assert.equal(durable.tracker.state, 'consumed');
        assert.equal(durable.attempt, prepared.claim);
        assert.equal(durable.base.handoff_digest, f.mod('run-store').digest(verifiedHandoff(f, EPIC_A, BRANCH[A])));
        assert.equal(durable.worktree, prepared.worktree);
        assert.equal(f.gitAt(prepared.worktree, 'rev-parse', 'HEAD'), f.landing);
        const shared = f.mod('run-store').createRepositoryEffectStore().read();
        const creates = Object.values(shared.intents).filter(intent => intent.operation.action === 'create');
        assert.deepEqual(creates.map(intent => [intent.intent_id, intent.identity.graph_dir, intent.epoch, intent.fingerprint]),
          [[request.claim, f.graph, f.bindings.a.epoch, durable.fingerprint]]);
      } else {
        hold(result, /TRACKER_STALE|RESYNC_REQUIRED|CANDIDATE_CHANGED/);
        hold(prepare(f, NEXT, request.claim), /TRACKER_REQUIRED|CANDIDATE_CHANGED|RESYNC_REQUIRED/);
      }
      assert.deepEqual(f.owner().checkpoint.parks, checkpoint);
      assert.deepEqual(reads, [[request.jira_key, 'claim', request.challenge]]);
      const front = output(f.dispatch(['epic-front']));
      assert.ok(!JSON.stringify(front).includes(B));
      assert.ok(!fs.existsSync(path.join(f.env.SHIPYARD_WORKTREE_ROOT, B)));
      countEffects(f, [['merge', 9]]);
    });
  }

  for (const variant of ['after squash', 'before retarget', 'lost retarget acknowledgement', 'delayed retarget readback']) {
    pilot(3, variant + ' in an open same-phase stack following a branch rename', async t => {
      const f = fixture(t, tracked, { parent: true, child: true, carrier: true, historical: true });
      f.sync();
      const state = f.snapshot().state;
      assert.equal(state[A].pr, f.beforeRename.pr);
      assert.notEqual(state[A].branch, f.beforeRename.branch);
      assert.equal(state[A].pr_branch, RENAMED);
      assert.equal(state[NEXT].pr_base, RENAMED);
      const competing = { tickets: Object.fromEntries(Object.entries(f.tickets).filter(([, row]) => row.phase === '55')), epics: f.epics };
      write(path.join(f.foreignGraph, 'tickets.json'), competing);
      const other = f.mod('run-controller').bindEpic({ graphDir: f.foreignGraph, phase: 55 });
      assert.throws(() => f.controller.beginEpic(other), { code: 'EFFECT_HELD' });
      hold(f.cli('sentinel', ['merge', A, ...f.flags(f.bindings.a, f.foreignGraph), '--json']),
        /EPIC|SESSION|graph/i);
      f.modify(remote => {
        if (variant === 'after squash') remote.mergeFault = 'kill';
        if (variant === 'lost retarget acknowledgement') remote.editFault = 'lost';
        if (variant === 'delayed retarget readback') remote.editFault = 'delayed';
      });
      const env = variant === 'before retarget' ? { SHIPYARD_PILOT_RETARGET_GRAPH: f.graph } : undefined;
      const result = await f.start('sentinel', ['merge', A, ...f.flags(), '--json'], { env }).done;
      const before = f.owner().checkpoint.handoff[A];
      assert.equal(f.remote().prs[9].merge_commit_sha, f.landing);
      if (variant === 'after squash') {
        assert.equal(result.signal, 'SIGKILL', description(result));
        assert.equal(before.status, 'pending');
        assert.equal(before.landingOid, undefined);
      } else if (variant === 'before retarget') {
        assert.equal(result.signal, 'SIGKILL', description(result));
        assert.equal(before.landingOid, f.landing);
        assert.equal(before.children[NEXT].status, 'pending');
        assert.equal(f.remote().prs[10].base.ref, RENAMED);
        const owner = f.controller.attachEpic(f.graph, f.bindings.a);
        assert.equal(f.controller.readEffect(owner, before.children[NEXT].intentId).claim, null);
      } else if (variant === 'delayed retarget readback') {
        assert.match(output(result).results[0].blockers.join(' '), /awaiting live confirmation/);
        assert.equal(before.children[NEXT].status, 'uncertain');
        assert.equal(f.remote().prs[10].base.ref, BRANCH[CARRIER]);
        const held = merge(f);
        assert.equal(held.merged, false);
        assert.match(held.blockers.join(' '), /awaiting live confirmation/);
        assert.deepEqual(f.owner().checkpoint.handoff[A], before);
        countEffects(f, [['merge', 9], ['edit', 10]]);
      } else {
        assert.equal(result.status, 0, description(result));
        assert.equal(f.remote().prs[10].base.ref, BRANCH[CARRIER]);
      }
      f.modify(remote => { delete remote.mergeFault; delete remote.editFault; delete remote.retargetReadback; });
      const recovered = merge(f);
      assert.equal(recovered.merged, true, JSON.stringify(recovered));
      const proof = verifiedHandoff(f, BRANCH[CARRIER], RENAMED, before.intentId);
      assert.equal(proof.carrier.number, 8);
      assert.equal(proof.children[NEXT].headOid, f.childOid);
      assert.equal(proof.children[NEXT].formerBase, RENAMED);
      assert.equal(proof.childBases[NEXT], BRANCH[CARRIER]);
      assert.equal(f.remote().prs[10].base.ref, BRANCH[CARRIER]);
      assert.equal(f.remote().prs[8].state, 'open');
      countEffects(f, [['merge', 9], ['edit', 10]]);
    });
  }

  for (const variant of ['stale generation', 'missing metadata', 'wrong branch', 'late epoch']) {
    pilot(4, variant + ' holds before a native effect', t => {
      const f = fixture(t, tracked);
      f.sync();
      const approved = grant(f, A);
      const files = ['delivery-state.json', 'delivery-front.json', 'delivery-state-meta.json']
        .map(name => path.join(f.graph, name));
      const old = files.map(file => fs.readFileSync(file, 'utf8'));
      if (variant === 'wrong branch') {
        const prepared = output(prepare(f, A, approved.claim));
        confirmedSetup(f, A, approved.claim);
        f.gitAt(prepared.worktree, 'branch', '-m', 'ticket/wrong');
        assertHeldLaunch(f, A, approved.claim, prepared.worktree, /WORKTREE_BRANCH_MISMATCH/);
      } else if (variant === 'late epoch') {
        const binding = f.bindings.a;
        f.bindings.a = expiryTakeover(f);
        f.sync();
        hold(f.dispatch(['prepare', A, '--claim', approved.claim, '--runtime', 'codex'], { binding }), /SESSION_FENCED|EPIC_OWNER_REQUIRED/);
        assertHeldLaunch(f, A, approved.claim, f.board, /SESSION_FENCED|EPIC_OWNER_REQUIRED/, { binding });
      } else {
        if (variant === 'stale generation') {
          f.sync(f.bindings.b);
          for (const [index, file] of files.entries()) write(file, old[index]);
        } else fs.unlinkSync(files[2]);
        hold(prepare(f, A, approved.claim), /RESYNC_REQUIRED|PUBLICATION/);
        assert.ok(!fs.existsSync(path.join(f.env.SHIPYARD_WORKTREE_ROOT, A)));
      }
      assert.notEqual(attempt(f, approved.claim)?.status, 'native');
      countEffects(f, []);
    });
  }

  pilot(5, 'ordinary prepare contenders link one attempt and refuse an overlapping graph', async t => {
    const f = fixture(t, tracked);
    f.sync();
    const a = grant(f, A);
    const args = ['prepare', '--graph', f.graph, '--phase', '55', '--ticket', A, '--claim', a.claim, '--runtime', 'codex'];
    const results = await Promise.all([f.start('epic-restart', args).done, f.start('epic-restart', args).done]);
    assert.equal(results.filter(result => result.status === 0).length, 1, results.map(description).join('\n'));
    const winner = output(results.find(result => result.status === 0));
    const loser = results.find(result => result.status !== 0);
    hold(loser, /RECONCILE_REQUIRED|TRACKER_REQUIRED|EFFECT_HELD|LOCK|NOT_ACTIONABLE|CANDIDATE_CHANGED/);
    assert.equal(attempt(f, a.claim).worktree, winner.worktree);
    assert.equal(attempt(f, a.claim).status, 'setup');
    write(path.join(f.foreignGraph, 'tickets.json'), { tickets: f.tickets, epics: f.epics });
    const overlap = f.mod('run-controller').bindEpic({ graphDir: f.foreignGraph, phase: 55 });
    assert.throws(() => f.controller.beginEpic(overlap), { code: 'EFFECT_HELD' });
    assertHeldLaunch(f, A, null, winner.worktree, /CLAIM_REQUIRED/);
    const links = Object.values(f.owner().checkpoint.intents).filter(intent => intent.intent_id === a.claim);
    assert.equal(links.length, 1);
    assert.equal(links[0].fingerprint, attempt(f, a.claim).fingerprint);
    countEffects(f, []);
  });

  pilot(5, 'a dead prepare writer leaves one shared claim and cannot replay without a receipt', async t => {
    const f = fixture(t, tracked);
    f.sync();
    const a = grant(f, A);
    const fault = f.start('epic-restart', ['prepare', '--graph', f.graph, '--phase', '55', '--ticket', A,
      '--claim', a.claim, '--runtime', 'codex'], { env: { SHIPYARD_PILOT_CUT: 'local-claim' } });
    assert.equal((await fault.done).signal, 'SIGKILL', description(fault));
    assert.equal(attempt(f, a.claim).reserving, true);
    const shared = f.mod('run-store').createRepositoryEffectStore().read();
    const entry = Object.values(shared.intents).find(item => item.intent_id === a.claim);
    assert.equal(entry.identity.graph_dir, f.graph);
    assert.equal(entry.epoch, f.bindings.a.epoch);
    assert.equal(entry.status, 'linked');
    ageDeadLocks(f, fault.child.pid);
    hold(prepare(f, A, a.claim), /RECONCILE_REQUIRED|EFFECT_HELD/);
    hold(f.dispatch(['claim-reconcile', '--claim', a.claim]), /RECONCILE_REQUIRED/);
    assert.ok(!fs.existsSync(path.join(f.env.SHIPYARD_WORKTREE_ROOT, A)));
    countEffects(f, []);
  });

  pilot(6, 'A completes its last ticket and Stop while B has eligible work', t => {
    const f = fixture(t, tracked, { parent: true, final: true, jira: false });
    f.sync();
    assert.equal(merge(f).merged, true);
    f.sync();
    verifiedHandoff(f, EPIC_A, BRANCH[A]);
    assert.equal(output(f.dispatch(['epic-front'])).kind, 'complete');
    assert.deepEqual(output(f.dispatch(['epic-front'], { binding: f.bindings.b })).candidates, [B]);
    const before = f.owner(f.bindings.b);
    assert.equal(armStop(f, f.bindings.a, 'phase55-complete-a'), null);
    assert.equal(armStop(f, f.bindings.b, 'phase55-continuing-b')?.decision, 'block');
    assert.deepEqual(f.owner(f.bindings.b).checkpoint.handoff, before.checkpoint.handoff);
    countEffects(f, [['merge', 9]]);
  });

  for (const variant of ['revoked Jira eligibility', 'target ref moved']) {
    pilot(7, variant + ' invalidates setup before native launch', t => {
      const f = fixture(t, tracked);
      f.sync();
      const reads = [];
      const approved = grant(f, A, reads);
      const prepared = output(prepare(f, A, approved.claim));
      const pending = challenge(f, A, 'setup', approved.claim);
      const result = trackerRecord(f, A, pending, trackerRead(f, pending, reads,
        variant === 'revoked Jira eligibility' ? { accountId: 'new-owner' } : null));
      assert.equal(output(result).eligible, variant !== 'revoked Jira eligibility');
      if (variant === 'target ref moved') f.remoteGit('update-ref', 'refs/heads/' + EPIC_A, f.landing);
      hold(f.dispatch(['confirm-setup', A, '--claim', approved.claim]), /TRACKER_REQUIRED|BASE_MOVED|BASE_PROOF_REQUIRED/);
      assertHeldLaunch(f, A, approved.claim, prepared.worktree, /TRACKER_REQUIRED|BASE_MOVED|CLAIM_REQUIRED|CANDIDATE_CHANGED|ATTEMPT_UNKNOWN/);
      assert.deepEqual(reads.map(item => item[1]), ['claim', 'setup']);
      assert.equal(f.gitAt(prepared.worktree, 'rev-parse', 'HEAD'), f.oid);
      assert.notEqual(attempt(f, approved.claim).status, 'native');
      if (variant === 'target ref moved') {
        f.sync();
        assert.equal(f.snapshot().state[A].base_oid, f.landing);
      }
      countEffects(f, []);
    });
  }

  pilot(7, 'a changed verified handoff fences setup with the ref and tracker approval intact', t => {
    const f = fixture(t, tracked, { parent: true });
    f.sync();
    assert.equal(merge(f).merged, true);
    f.track(EPIC_A);
    f.sync();
    const proof = verifiedHandoff(f, EPIC_A, BRANCH[A]);
    const reads = [];
    const approved = grant(f, NEXT, reads);
    const prepared = output(prepare(f, NEXT, approved.claim));
    const digest = f.mod('run-store').digest;
    assert.equal(prepared.base.handoff_digest, digest(proof));
    const setup = grant(f, NEXT, reads, 'setup', approved.claim);
    f.controller.updateEpic(f.bindings.a, cp => {
      cp.handoff[A].targetOid = f.oid;
    });
    assert.notEqual(digest(f.owner().checkpoint.handoff[A]), prepared.base.handoff_digest);
    assert.equal(f.snapshot().observation.scheduling.admission_eligibility[NEXT].handoff, prepared.base.handoff_digest);
    assert.equal(f.remoteGit('rev-parse', EPIC_A), prepared.base.oid);
    hold(f.dispatch(['confirm-setup', NEXT, '--claim', approved.claim]), /NOT_ACTIONABLE/);
    assertHeldLaunch(f, NEXT, approved.claim, prepared.worktree, /TRACKER_REQUIRED|NOT_ACTIONABLE|CANDIDATE_CHANGED/);
    const durable = attempt(f, approved.claim);
    assert.equal(durable.status, 'setup');
    assert.equal(durable.tracker.nonce, setup.challenge);
    assert.equal(durable.tracker.state, 'confirmed');
    assert.equal(durable.dispatch_id, undefined);
    assert.deepEqual(reads.map(item => item[1]), ['claim', 'setup']);
    countEffects(f, [['merge', 9]]);
    assert.equal(pushCount(f), 0);
  });
}

function publishInput(f, prepared, t, ticket = A) {
  const { claim, worktree } = prepared;
  const admission = f.mod('epic-admission');
  const { createDispatchBoundary, createDurableRecorder } = f.mod('dispatch-boundary');
  const boundaryStore = path.join(f.area, 'publication-receipts');
  const recorder = createDurableRecorder(boundaryStore);
  const boundary = createDispatchBoundary({ recorder, adapters: { claude: {
    launch(selection) {
      const launch_id = 'phase55-fixture-executor';
      return { receipt_type: 'adr-014.application', runtime: 'claude', role: 'executor', launch_id,
        dispatch_id: selection.dispatch_id, policy_hash: selection.policy_hash, requested_model: selection.requested_model,
        requested_effort: selection.requested_effort, applied_model: selection.model, observed_model: selection.model,
        applied_effort: selection.effort, observed_effort: selection.effort, compliance: 'verified',
        compliance_proof: { boundary: 'adr-014.dispatch-boundary', status: 'verified', launch_id,
          dispatch_id: selection.dispatch_id, policy_hash: selection.policy_hash } };
    },
  } } });
  const launched = boundary.dispatch({ runtime: 'claude', role: 'executor', signals: {} }, { ticket });
  const dispatchId = 'dd-' + randomUUID();
  const request = { graphDir: f.graph, ticket, runtime: 'claude', claim, dispatchId };
  admission.advanceDispatch(request, f.opt());
  admission.advanceDispatch({ ...request, pid: process.pid }, f.opt());
  admission.consumeNative({ ...request, worktree }, f.opt(f.bindings.a, {
    env: f.boundEnv(f.bindings.a, { SHIPYARD_EPIC_ATTEMPT: claim }),
  }));
  const proofProcess = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { detached: true, timeout: 5000 });
  assert.equal(proofProcess.status, 0, description(proofProcess));
  assert.equal(f.mod('run-controller').effectProcessPresent(-proofProcess.pid), false);
  f.controller.updateEpic(f.bindings.a, cp => {
    cp.recovery.admission.attempts[claim].detached_pid = proofProcess.pid;
  });
  const file = f.tickets[ticket].files[0];
  write(path.join(worktree, file), 'fixture executor change\n');
  f.gitAt(worktree, 'add', file);
  f.gitAt(worktree, 'commit', '-qm', 'Fixture executor change');
  const artifacts = f.mod('role-artifact');
  write(path.join(worktree, artifacts.PR_BODY_NAME), 'Ticket: ' + ticket + '\n\nFixture implementation.\n');
  write(path.join(worktree, artifacts.EVIDENCE_NAME), 'Disposable fixture verification.\n');
  t.mock.method(os, 'homedir', () => f.area);
  const sealed = artifacts.seal({ ticket, role: 'executor', worktreePath: worktree, base: prepared.base.base,
    recorder, dispatchId: launched.receipt.dispatch_id,
    result: { status: 'committed', id: ticket, summary: 'Fixture implementation', blocking_count: 0 } });
  const stateDir = path.join(f.area, '.local', 'state', 'shipyard', 'dispatch', dispatchId);
  const resultFile = path.join(stateDir, 'result.jsonl');
  write(path.join(stateDir, 'record.json'), { dispatch_id: dispatchId, ticket, role: 'executor',
    attempt: claim, pid: proofProcess.pid, graph_dir: f.graph, boundary_store: boundaryStore, result: resultFile });
  write(resultFile, JSON.stringify({ ...sealed, id: ticket, status: 'committed',
    dispatch_id: launched.receipt.dispatch_id, boundary_store: boundaryStore }) + '\n');
  assert.equal(output(f.dispatch(['wait', '--dispatch', dispatchId, '--timeout-ms', '2000'])).status, 'exited-ok');
  return ['publish', ticket, '--claim', claim, '--boundary-store', boundaryStore,
    '--dispatch-id', launched.receipt.dispatch_id, '--artifact', sealed.artifact_ref, '--artifact-digest', sealed.artifact_digest];
}

const pushCount = f => {
  const log = path.join(f.area, 'push.log');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0;
};

if (require.main === module) for (const tracked of [true, false]) {
  const layout = tracked ? 'tracked' : 'ignored';
  for (const fault of ['kill', 'lost']) {
    test('pilot 5 ' + layout + ' | ordinary Phase C recovers a ' + fault + ' after the remote draft', { timeout: 100_000 }, async t => {
      const f = fixture(t, tracked, { runtime: 'claude', jira: false });
      f.sync();
      const challenge = grant(f, A);
      const prepared = output(prepare(f, A, challenge.claim));
      confirmedSetup(f, A, challenge.claim);
      const publish = publishInput(f, prepared, t);
      const neighbor = structuredClone(f.owner(f.bindings.b));
      f.modify(remote => { remote.createFault = fault; });
      const old = f.bindings.a;
      const process = f.start('deliver-dispatch', [...publish, '--graph-dir', f.graph], { cwd: prepared.worktree });
      write(path.join(f.area, 'publisher.pid'), String(process.child.pid));
      const cut = await process.done;
      if (fault === 'kill') assert.equal(cut.signal, 'SIGKILL', description(cut));
      else hold(cut, /PUBLISH_REFUSED/);
      assert.equal(f.remote().prs[80].head.sha, f.gitAt(prepared.worktree, 'rev-parse', 'HEAD'));
      assert.equal(f.ledger()[A], undefined);
      assert.equal(pushCount(f), 1);
      const pending = Object.values(f.owner().checkpoint.intents).find(row => row.intent_id === 'publish-' + challenge.claim);
      assert.equal(pending.operation.details.attempt, challenge.claim);
      const { effectProcessPresent } = f.mod('run-controller');
      const shared = f.mod('run-store').createRepositoryEffectStore().read();
      const runner = Object.values(shared.intents).find(row => row.intent_id === pending.intent_id)?.runner;
      for (let i = 0; runner?.group && effectProcessPresent(-runner.group) && i < 100; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(!runner?.group || !effectProcessPresent(-runner.group));
      f.bindings.a = expiryTakeover(f);
      f.sync();
      const before = f.events();
      const ledgerBeforeRecovery = f.ledger();
      hold(f.dispatch(publish, { cwd: prepared.worktree, binding: old }), /SESSION_FENCED|EPIC_OWNER_REQUIRED/);
      assert.deepEqual(f.events(), before);
      assert.deepEqual(f.ledger(), ledgerBeforeRecovery);
      for (const negative of ['unreadable', 'conflicting']) {
        const original = f.remote().prs[80].body;
        f.modify(remote => {
          if (negative === 'unreadable') remote.unreadable = true;
          else remote.prs[80].body = 'Ticket: ' + A + '\nDifferent publication\n';
        });
        hold(f.dispatch(publish, { cwd: prepared.worktree }), /PR_UNVERIFIED|PUBLISH_REFUSED/);
        assert.equal(pushCount(f), 1);
        assert.deepEqual(f.ledger(), ledgerBeforeRecovery);
        assert.deepEqual(f.events(), before);
        f.modify(remote => { delete remote.unreadable; remote.prs[80].body = original; });
      }
      const result = output(f.dispatch(publish, { cwd: prepared.worktree }));
      assert.equal(result.pr, 80);
      assert.equal(result.intent, pending.intent_id);
      assert.equal(output(f.dispatch(publish, { cwd: prepared.worktree })).pr, 80);
      assert.deepEqual(Object.keys(f.ledger()), [A]);
      const ledger = f.ledger()[A];
      assert.deepEqual([ledger.number, ledger.head, ledger.repo], [80, BRANCH[A], REPO]);
      assert.equal(pushCount(f), 1);
      const effects = f.events().filter(row => row.pr === 80);
      assert.deepEqual(effects.map(row => row.kind), ['create', 'comment', 'reviewer']);
      assert.deepEqual(f.owner(f.bindings.b), neighbor);
      const published = Object.values(f.owner().checkpoint.intents).find(row => row.intent_id === pending.intent_id);
      assert.equal(published.status, 'settled');
      assert.equal(published.settlement.evidence.pr, 80);
    });
  }
}

async function bindLegacy(f) {
  f.git('config', 'protocol.allow', 'never');
  const { createRestart } = f.mod('epic-restart');
  const calls = [];
  const restart = createRestart({ graphDir: f.graph, phase: 56, ownerPid: process.pid, fixtureIO: {
    step(script, args, options) {
      calls.push([script, args]);
      if (script === 'git') {
        const observed = spawnSync('git', args, { cwd: options.cwd, encoding: 'utf8', env: f.env, timeout: 15_000 });
        assert.ok([0, 2].includes(observed.status), description(observed));
        return observed.status === 2;
      }
      const env = { SHIPYARD_GRAPH_DIR: f.graph, SHIPYARD_EPIC_BINDING: options.env.SHIPYARD_EPIC_BINDING };
      if (script === 'gh') {
        const observed = spawnSync(path.join(f.area, 'bin', 'gh'), args, {
          cwd: options.cwd, encoding: 'utf8', env: { ...f.env, ...env }, timeout: 15_000,
        });
        return output(observed);
      }
      const result = f.cli(path.basename(script, '.cjs'), args, { cwd: options.cwd, env });
      if (script !== 'state-sync.cjs') return output(result);
      assert.equal(result.status, 0, description(result));
      return result.stdout;
    },
  } });
  const now = Date.now();
  const proof = {
    approval: { kind: 'fixture', identity: restart.status().identity, approved_at: now, approved_by: 'fixture operator',
      reference: 'disposable pilot rehearsal', abort_by: 'fixture operator' },
    pilot: { tracked: 'pass', ignored: 'pass' },
    platforms: { macos: 'quiescent', ci: 'quiescent' },
    bounds: Object.fromEntries(['idle_poll', 'gsd_rebuild', 'observer', 'quiescence'].map(key => [key, { measured: 1, accepted: 2 }])),
    deadline_at: now + 90_000, grace_ms: 1000,
  };
  assert.throws(() => restart.request('bind-legacy', { ...proof, approval: null }), { code: 'ROLLOUT_DISABLED' });
  const drained = restart.request('bind-legacy', proof);
  const guard = f.mod('lock').gitGuardStatus(f.board);
  const worktrees = f.git('worktree', 'list', '--porcelain', '-z').split('\0')
    .filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length));
  const evidence = { ...proof, transition: drained.restart.id,
    epic: { intake_closed: true, complete: true, observed_at: Date.now(), processes: [] },
    repositories: [{ checkout: f.board, common: guard.common, generation: guard.generation, legacy_lock: guard.lock?.identity ?? null,
      worktrees, intake_closed: true, complete: true, observed_at: Date.now(), processes: [] }],
  };
  const rebuilt = await restart.reconcile(evidence);
  assert.deepEqual(rebuilt.restart.holds, []);
  const legacy = restart.complete(evidence);
  assert.equal(legacy.mode, 'legacy');
  assert.equal(legacy.restart.stage, 'complete');
  assert.ok(calls.filter(([script]) => script === 'state-sync.cjs').length >= 2);
  assert.ok(calls.some(([script, args]) => script === 'deliver-dispatch.cjs' && args[0] === 'aggregate-pr'));
  f.bindings.b = legacy.binding;
  return legacy.binding;
}

function lifecycleCommand(f, binding, action, selector) {
  return f.cli('epic-restart', ['git-effect', '--graph', f.graph, '--phase', String(binding.phase),
    '--binding', JSON.stringify(binding), '--action', action, '--worktree', f.board, ...selector], { binding, cwd: f.board });
}

async function scopedLifecycle(f) {
  f.sync();
  const root = f.env.SHIPYARD_WORKTREE_ROOT;
  const worktree = ticket => path.join(root, ticket);
  fs.mkdirSync(root, { recursive: true });
  for (const ticket of [A, B]) f.git('worktree', 'add', '-q', worktree(ticket), BRANCH[ticket]);
  const active = f.bindings.a;
  const beforeLegacy = structuredClone(f.owner());
  const legacy = await bindLegacy(f);
  assert.deepEqual(f.owner(), beforeLegacy);
  for (const [owner, ticket, epic] of [[active, A, EPIC_A], [legacy, B, EPIC_B]]) {
    const view = output(f.cli('epic-restart', ['view', '--graph', f.graph, '--phase', String(owner.phase),
      '--binding', JSON.stringify(owner)], { binding: owner }));
    assert.deepEqual(view.authorizedIds, [ticket]);
    assert.equal(output(lifecycleCommand(f, owner, 'ensure', ['--branch', epic])).branch, epic);
  }

  const refs = () => f.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes');
  const before = { refs: refs(), remote: f.remote(), effects: f.events(), a: f.owner(), b: f.owner(legacy), pushes: pushCount(f) };
  const unbound = { binding: legacy, env: { SHIPYARD_EPIC_BINDING: undefined, SHIPYARD_GRAPH_DIR: f.graph } };
  const direct = [
    f.shell('epic-branch', ['refresh', EPIC_A, 'main'], unbound),
    f.shell('epic-branch', ['retarget', '9', 'main', '--graph', f.graph, '--repo', REPO], unbound),
    f.shell('ticket-worktree', ['remove', A], unbound),
    f.shell('ticket-worktree', ['gc', '--prune', '--json'], unbound),
  ];
  for (const result of direct.slice(0, 3)) hold(result, /lock|protected|bound|recover|guard|owner|authority/i);
  assert.ok([0, 75].includes(direct[3].status), description(direct[3]));
  const ingress = output(f.sentinel(['merge', A], { binding: legacy }));
  assert.ok(ingress.results.every(row => row.merged === false));
  hold(lifecycleCommand(f, legacy, 'cleanup', ['--ticket', A]), /TARGET_UNVERIFIED/);
  hold(lifecycleCommand(f, active, 'cleanup', ['--ticket', B]), /TARGET_UNVERIFIED/);
  assert.equal(refs(), before.refs);
  assert.deepEqual(f.remote(), before.remote);
  assert.deepEqual(f.events(), before.effects);
  assert.deepEqual(f.owner(), before.a);
  assert.deepEqual(f.owner(legacy), before.b);
  assert.equal(pushCount(f), before.pushes);

  const cleanupFailures = [];
  for (const [binding, ticket, neighbor, other, pr, otherPr] of [
    [legacy, B, A, active, 19, 9], [active, A, B, legacy, 9, 19],
  ]) {
    const untouched = structuredClone(f.owner(other));
    const neighborPr = structuredClone(f.remote().prs[otherPr]);
    const neighborHead = f.remoteGit('rev-parse', 'refs/heads/' + BRANCH[neighbor]);
    const neighborWorktree = fs.existsSync(worktree(neighbor))
      ? f.gitAt(worktree(neighbor), 'rev-parse', 'HEAD') : null;
    const result = output(f.sentinel(['merge', ticket], { binding })).results[0];
    assert.equal(result.merged, true, JSON.stringify(result));
    assert.equal(result.handoff.parent.number, pr);
    f.sync(binding);
    const row = f.snapshot().state[ticket];
    assert.equal(row.reapable, true);
    assert.deepEqual(row.pr_binding, { ticket, repo: REPO, number: pr, branch: BRANCH[ticket] });
    assert.equal(row.head_sha, f.remote().prs[pr].head.sha);
    assert.equal(row.merge_sha, result.handoff.landingOid);
    assert.notEqual(row.head_sha, row.merge_sha);
    const cleanup = lifecycleCommand(f, binding, 'cleanup', ['--ticket', ticket]);
    if (cleanup.status === 0) {
      assert.equal(output(cleanup).action, 'cleanup');
      assert.equal(fs.existsSync(worktree(ticket)), false);
      assert.equal(f.git('branch', '--list', BRANCH[ticket]), '');
    } else {
      cleanupFailures.push({ ticket, status: cleanup.status, diagnosis: description(cleanup).trim() });
      assert.equal(fs.existsSync(worktree(ticket)), true);
    }
    assert.equal(f.remoteGit('rev-parse', 'refs/heads/' + BRANCH[neighbor]), neighborHead);
    assert.deepEqual(f.remote().prs[otherPr], neighborPr);
    assert.deepEqual(f.owner(other), untouched);
    assert.equal(fs.existsSync(worktree(neighbor)), neighborWorktree !== null);
    if (neighborWorktree !== null) assert.equal(f.gitAt(worktree(neighbor), 'rev-parse', 'HEAD'), neighborWorktree);
    assert.equal(armStop(f, binding, 'phase55-lifecycle-' + binding.phase), null);
  }
  countEffects(f, [['merge', 19], ['merge', 9]]);
  assert.equal(pushCount(f), before.pushes);
  assert.deepEqual(cleanupFailures, [], 'Both ordinary cleanup commands must complete from the real merged-state publication');
}

if (require.main === module) for (const tracked of [true, false]) {
  test('pilot lifecycle ' + (tracked ? 'tracked' : 'ignored') + ' | upgraded legacy and active scopes recover and clean up independently',
    { timeout: 100_000 }, async t => {
      const f = fixture(t, tracked, { parent: true, final: true, legacy: true, neighbor: true, jira: false });
      await scopedLifecycle(f);
    });

  test('pilot lifecycle ' + (tracked ? 'tracked' : 'ignored') + ' | landed cache recovers the exact cleanup head',
    { timeout: 90_000 }, t => {
      const f = fixture(t, tracked, { parent: true, final: true, jira: false });
      const worktree = path.join(f.env.SHIPYARD_WORKTREE_ROOT, A);
      fs.mkdirSync(path.dirname(worktree), { recursive: true });
      f.git('worktree', 'add', '-q', worktree, BRANCH[A]);
      f.sync();
      const result = merge(f);
      assert.equal(result.merged, true, JSON.stringify(result));
      verifiedHandoff(f, EPIC_A, BRANCH[A], result.handoff.intentId);
      f.remoteGit('update-ref', 'refs/heads/main', f.landing);
      f.remoteGit('update-ref', 'refs/heads/' + BRANCH[A], f.oid);
      f.modify(remote => {
        remote.reportAhead = true;
        const parent = remote.prs[9];
        remote.prs[29] = { ...parent, number: 29, title: 'Phase 55', html_url: 'https://github.com/' + REPO + '/pull/29',
          head: { ...parent.head, ref: EPIC_A, sha: f.landing }, base: { ...parent.base, ref: 'main', sha: f.landing } };
        parent.fixtureHeadOid = null;
      });
      f.mod('pr-ledger').recordPr({ graphDir: f.graph, ticket: A, number: 9, head: BRANCH[A] });
      const initial = f.cli('state-sync', [...f.flags(), '--full']);
      assert.equal(initial.status, 0, description(initial));
      const merged = () => {
        const snapshot = f.snapshot();
        assert.equal(snapshot.ok, true, snapshot.reason);
        const row = snapshot.state[A];
        assert.equal(row.status, 'merged');
        assert.equal(row.merge_sha, f.landing);
        assert.deepEqual(row.pr_binding, { ticket: A, repo: REPO, number: 9, branch: BRANCH[A] });
        assert.equal(row.epic_pr.landed, true);
        assert.equal(row.reapable, true);
        return row;
      };
      const cached = merged();
      assert.equal(cached.head_sha, undefined);
      f.modify(remote => { remote.prs[9].fixtureHeadOid = 'not-an-oid'; });
      f.sync();
      assert.deepEqual(merged(), cached);
      const cleanup = () => lifecycleCommand(f, f.bindings.a, 'cleanup', ['--ticket', A]);
      hold(cleanup(), /TARGET_UNVERIFIED.*exact local head/s);
      assert.equal(f.gitAt(worktree, 'rev-parse', 'HEAD'), f.source);

      f.modify(remote => {
        delete remote.prs[9].fixtureHeadOid;
        remote.prs[9].merge_commit_sha = f.oid;
      });
      f.sync();
      assert.deepEqual(merged(), cached);
      hold(cleanup(), /TARGET_UNVERIFIED.*exact local head/s);
      assert.equal(f.gitAt(worktree, 'rev-parse', 'HEAD'), f.source);

      f.modify(remote => { remote.prs[9].merge_commit_sha = f.landing; });
      f.sync();
      assert.deepEqual(merged(), { ...cached, head_sha: f.source });
      assert.equal(output(cleanup()).action, 'cleanup');
      assert.equal(fs.existsSync(worktree), false);
      assert.equal(f.git('branch', '--list', BRANCH[A]), '');
      assert.equal(f.remoteGit('rev-parse', 'refs/heads/' + BRANCH[A]), f.oid);
      countEffects(f, [['merge', 9]]);
      assert.equal(pushCount(f), 0);
    });
}

Object.assign(module.exports, { bindLegacy, scopedLifecycle, publishInput, expiryTakeover, pushCount });

async function cascadeRecovery(f) {
  f.sync();
  const worktree = path.join(f.env.SHIPYARD_WORKTREE_ROOT, NEXT);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  f.git('worktree', 'add', '-q', worktree, BRANCH[NEXT]);
  const neighbor = structuredClone(f.owner(f.bindings.b));
  const remoteNeighbor = f.remote().prs[19];
  const direct = (stage, binding = f.bindings.a) => f.cli('base-merge', [
    NEXT, '--graph', f.graph, '--worktree', worktree, '--base', EPIC_A, '--parent', A, '--stage', stage, '--json',
  ], { cwd: worktree, binding });
  hold(direct('merge', f.bindings.b), /phase|SCOPE|owner/i);
  const old = f.bindings.a;
  const cut = await f.start('sentinel', ['merge', A, ...f.flags(), '--json'], {
    env: { SHIPYARD_PILOT_CUT: 'repair-push' },
  }).done;
  const result = output(cut).results[0];
  assert.equal(result.merged, true, JSON.stringify(result));
  assert.equal(result.cascade[0].status, 'held');
  assert.equal(pushCount(f), 1);
  const record = f.owner().checkpoint;
  const [reservation] = Object.values(record.intents).filter(intent => intent.operation.action === 'base-repair');
  const repair = record.recovery.base_repairs[reservation.intent_id];
  assert.equal(repair.push_started, true);
  assert.notEqual(repair.pushed, true);
  const head = f.gitAt(worktree, 'rev-parse', 'HEAD');
  assert.equal(repair.result, head);
  assert.equal(f.remoteGit('rev-parse', BRANCH[NEXT]), head);
  assert.equal(f.gitAt(worktree, 'rev-list', '--count', '--merges', f.childOid + '..HEAD'), '1');
  f.gitAt(worktree, 'merge-base', '--is-ancestor', f.landing, head);
  assert.equal(f.remote().prs[10].base.ref, EPIC_A);
  assert.equal(lines(path.join(f.graph, 'delivery-log.jsonl')).filter(event => event.event === 'base_merge').length, 0);
  f.bindings.a = expiryTakeover(f);
  f.sync();
  hold(direct('publish', old), /SESSION_FENCED|EPIC_OWNER_REQUIRED|owner/i);
  const resumed = merge(f);
  assert.equal(resumed.merged, true, JSON.stringify(resumed));
  assert.equal(resumed.cascade[0].action, 'wait-ci', JSON.stringify(resumed.cascade));
  assert.equal(resumed.cascade[0].head, head);
  assert.equal(pushCount(f), 1);
  const journal = lines(path.join(f.graph, 'delivery-log.jsonl')).filter(event => event.event === 'base_merge');
  assert.deepEqual(journal.map(event => [event.ticket, event.pr, event.head]), [[NEXT, 10, head]]);
  assert.deepEqual(f.remote().prs[19], remoteNeighbor);
  assert.deepEqual(f.owner(f.bindings.b), neighbor);
  assert.deepEqual(f.events().filter(event => ['merge', 'edit'].includes(event.kind)).map(event => [event.kind, event.pr]),
    [['merge', 9], ['edit', 10]]);
}

if (require.main === module) for (const tracked of [true, false]) {
  const layout = tracked ? 'tracked' : 'ignored';
  test('pilot 5 ' + layout + ' | competing approved graphs share one reservation slot', { timeout: 90_000 }, async t => {
    const f = fixture(t, tracked, { jira: false, max: 1, separateB: true });
    f.sync();
    const syncB = f.cli('state-sync', f.flags(f.bindings.b, f.foreignGraph), { binding: f.bindings.b });
    assert.equal(syncB.status, 0, description(syncB));
    const a = challenge(f, A, 'claim');
    const b = output(f.cli('deliver-dispatch', ['tracker-challenge', B, '--stage', 'claim', '--graph-dir', f.foreignGraph],
      { binding: f.bindings.b }));
    const attemptPrepare = (ticket, claim, binding) => f.start('epic-restart', ['prepare', '--graph', binding.graph_dir,
      '--phase', String(binding.phase), '--ticket', ticket, '--claim', claim, '--runtime', 'codex'], { binding }).done;
    const runs = await Promise.all([attemptPrepare(A, a.claim, f.bindings.a), attemptPrepare(B, b.claim, f.bindings.b)]);
    assert.equal(runs.filter(run => run.status === 0).length, 1, runs.map(description).join('\n'));
    const index = runs.findIndex(run => run.status === 0);
    const [ticket, id, owner] = index === 0 ? [A, a.claim, f.bindings.a] : [B, b.claim, f.bindings.b];
    const prepared = output(runs[index]);
    assert.equal(prepared.graph_dir, owner.graph_dir);
    assert.equal(prepared.claim, id);
    assert.equal(f.gitAt(prepared.worktree, 'branch', '--show-current'), BRANCH[ticket]);
    assert.ok(!fs.existsSync(path.join(f.env.SHIPYARD_WORKTREE_ROOT, index === 0 ? B : A)));
    hold(runs[1 - index], /CAPACITY_HELD|EFFECT_HELD|LOCK|WORKTREE_PROOF_REQUIRED/);
    const pool = f.mod('capacity-lease').createCapacityCoordinator({ storeDir: f.env.SHIPYARD_CAPACITY_STORE,
      projectId: f.graph, provider: 'openai', accountScope: f.env.SHIPYARD_CAPACITY_ACCOUNT_SCOPE, max: 1 });
    assert.equal(pool.snapshot().in_flight, 1);
    assert.equal(pool.snapshot().leases[0].lease_id, id);
    assert.equal(pool.snapshot().leases[0].project_id, owner.graph_dir);
    const [loserTicket, loserAttempt, loserOwner] = index === 0 ? [B, b.claim, f.bindings.b] : [A, a.claim, f.bindings.a];
    hold(f.cli('deliver-dispatch', ['launch', '--ticket', loserTicket, '--role', 'executor', '--runtime', 'codex',
      '--claim', loserAttempt, '--graph-dir', loserOwner.graph_dir], {
      binding: loserOwner, cwd: path.resolve(loserOwner.graph_dir, '../..'),
    }), /TRACKER_REQUIRED|ATTEMPT_UNKNOWN|WORKTREE_CHANGED|RECONCILE_REQUIRED/);
    countEffects(f, []);
  });

  test('pilot 3 ' + layout + ' | post-retarget base repair recovers an already pushed local merge',
    { timeout: 110_000 }, async t => {
      const f = fixture(t, tracked, { parent: true, child: true, neighbor: true, jira: false });
      await cascadeRecovery(f);
    });
}

module.exports.cascadeRecovery = cascadeRecovery;

if (require.main === module) for (const tracked of [true, false]) {
  const layout = tracked ? 'tracked' : 'ignored';
  test('pilot 5 ' + layout + ' | Phase C repairs a prepared stack onto its verified epic fallback',
    { timeout: 100_000 }, t => {
      const f = fixture(t, tracked, { parent: true, neighbor: true, jira: false, runtime: 'claude' });
      f.sync();
      const request = grant(f, NEXT);
      const prepared = output(prepare(f, NEXT, request.claim));
      assert.equal(prepared.base.oid, f.source);
      assert.equal(prepared.base.proof.number, 9);
      confirmedSetup(f, NEXT, request.claim);
      const publish = publishInput(f, prepared, t, NEXT);
      const neighbor = structuredClone(f.owner(f.bindings.b));
      const neighborPr = f.remote().prs[19];
      assert.equal(merge(f).merged, true);
      f.track(EPIC_A);
      f.sync();
      const handoff = verifiedHandoff(f, EPIC_A, BRANCH[A]);
      assert.equal(handoff.children[NEXT].status, 'absent');
      const result = output(f.dispatch(publish, { cwd: prepared.worktree }));
      assert.equal(result.pr, 80);
      assert.equal(result.base, EPIC_A);
      assert.equal(f.remote().prs[80].base.ref, EPIC_A);
      const head = f.remoteGit('rev-parse', BRANCH[NEXT]);
      f.gitAt(prepared.worktree, 'merge-base', '--is-ancestor', f.landing, head);
      assert.equal(f.gitAt(prepared.worktree, 'rev-list', '--count', '--merges', f.source + '..' + head), '1');
      assert.equal(pushCount(f), 1);
      const staged = Object.values(f.owner().checkpoint.intents).find(intent => intent.intent_id === result.intent);
      assert.equal(staged.operation.details.handoff_digest, f.mod('run-store').digest(handoff));
      assert.equal(staged.status, 'settled');
      assert.equal(f.ledger()[NEXT].number, 80);
      assert.deepEqual(f.remote().prs[19], neighborPr);
      assert.deepEqual(f.owner(f.bindings.b), neighbor);
    });
}

function assertPreflightFetch(f, trace, guard) {
  const fetches = lines(trace).filter(row => row.event === 'start' && row.argv.includes('fetch'));
  assert.equal(fetches.length, 1);
  const { argv } = fetches[0];
  const [remote, refspec] = argv.slice(-2);
  assert.equal(remote, 'origin');
  const [source, scratch] = refspec.split(':');
  assert.equal(source, 'refs/heads/' + EPIC_A);
  const destination = /^refs\/shipyard\/preflight\/(duty-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(scratch);
  assert.ok(destination, refspec);
  assert.equal(refspec, source + ':' + scratch);
  assert.ok(argv.every(arg => !arg.includes(EPIC_B)));
  const { intentKey } = f.mod('run-store');
  const intent = f.owner().checkpoint.intents[intentKey(f.bindings.a, destination[1])];
  assert.equal(intent?.operation.action, 'preflight');
  assert.equal(intent.operation.details.parent, guard);
  assert.equal(intent.operation.branch, source);
  assert.equal(intent.operation.base, f.oid);
  assert.equal(intent.settlement?.disposition, 'applied');
  assert.equal(f.git('rev-parse', '--verify', 'refs/remotes/origin/' + EPIC_A), f.oid);
  assert.equal(f.git('for-each-ref', '--format=%(refname)', 'refs/shipyard/preflight'), '');
}

module.exports.assertPreflightFetch = assertPreflightFetch;

if (require.main === module) for (const tracked of [true, false]) {
  const layout = tracked ? 'tracked' : 'ignored';
  test('pilot Step 4 ' + layout + ' | fallback and direct preflight use only the authorized A PR',
    { timeout: 90_000 }, async t => {
      const f = fixture(t, tracked, { parent: true, final: true, legacy: true, neighbor: true, jira: false, max: 1 });
      f.modify(remote => { remote.prs[9].checkFailed = true; remote.prs[19].checkFailed = true; });
      f.sync();
      const legacy = await bindLegacy(f);
      const old = f.bindings.a;
      f.bindings.a = expiryTakeover(f);
      f.sync();
      const admission = f.mod('epic-admission');
      const neighbor = structuredClone(f.owner(legacy));
      const dispatch = { graphDir: f.graph, ticket: A, runtime: 'codex', dispatchId: 'dd-' + randomUUID() };
      const enrolled = admission.guardAttempt(dispatch, f.opt());
      const ref = ['--worktree', f.board, '--graph-dir', f.graph, '--ticket', A, '--base', EPIC_A, '--json'];
      const stale = f.cli('sentinel-preflight', [...ref, '--guard', enrolled.guard], { binding: old });
      hold(stale, /SESSION_FENCED|EPIC_OWNER_REQUIRED|GUARD_CHANGED/);
      const unbound = f.cli('sentinel-preflight', ref, { env: { SHIPYARD_EPIC_BINDING: undefined } });
      hold(unbound, /PREFLIGHT_REFUSED|reservation|authenticated/);
      hold(f.dispatch(['guard-admit', A, '--action', 'ci-fix'], { binding: legacy }),
        /EPIC_MEMBERSHIP_MISMATCH|SESSION_FENCED|EPIC_OWNER_REQUIRED/);
      const trace = path.join(f.area, 'preflight.jsonl');
      const preflight = output(f.cli('sentinel-preflight', ['--round', '--worktree', f.board, '--graph-dir', f.graph,
        '--guard', enrolled.guard, '--json'], { env: { GIT_TRACE2_EVENT: trace } }));
      assert.deepEqual(preflight.repos.map(row => [row.root, row.base, row.base_oid]), [[f.board, EPIC_A, f.oid]]);
      assertPreflightFetch(f, trace, enrolled.guard);
      assert.equal(output(f.dispatch(['guard-reconcile', '--guard', enrolled.guard])).status, 'settled');
      const fallback = output(f.dispatch(['guard-admit', A, '--action', 'ci-fix']));
      const durable = attempt(f, fallback.duty);
      assert.equal(durable.member.pr, 9);
      assert.equal(durable.member.head_oid, f.source);
      assert.equal(durable.member.base, EPIC_A);
      assert.equal(durable.parent, null);
      assert.deepEqual(f.owner(legacy), neighbor);
      countEffects(f, []);
      assert.equal(pushCount(f), 0);
    });
}
