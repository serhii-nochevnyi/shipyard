'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { mock } = require('node:test');
const testAuthorityHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-home-')));
const testOriginalHomedir = os.homedir;
os.homedir = () => testAuthorityHome;
const testHomeEnv = Object.fromEntries(['HOME', 'XDG_STATE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']
  .map((name) => [name, process.env[name]]));
for (const name of Object.keys(testHomeEnv)) process.env[name] = testAuthorityHome;
process.on('exit', () => {
  os.homedir = testOriginalHomedir;
  for (const [name, value] of Object.entries(testHomeEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fs.rmSync(testAuthorityHome, { recursive: true, force: true });
});

const targetBin = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-gh-'));
fs.writeFileSync(path.join(targetBin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');
const git = args => cp.execFileSync('git', args, {encoding:'utf8'}).trim();
const args = process.argv.slice(2);
if (args[0] === 'repo') process.stdout.write('main');
else if (args[0] === 'pr' && args[1] === 'view') {
  let base = 'main';
  try { base = JSON.parse(fs.readFileSync('.planning/config.json')).git?.base_branch || base; } catch {}
  let oid; try { oid = git(['rev-parse','refs/remotes/origin/' + base]); } catch { oid = git(['rev-parse','HEAD']); }
  process.stdout.write(JSON.stringify({number:Number(args[2]),state:'OPEN',headRefName:git(['branch','--show-current']),
    headRefOid:git(['rev-parse','HEAD']),baseRefName:base,baseRefOid:oid}));
} else process.exit(2);
`, {mode:0o755});
const targetOldPath = process.env.PATH;
process.env.PATH = targetBin + path.delimiter + targetOldPath;
process.on('exit', () => { process.env.PATH = targetOldPath; fs.rmSync(targetBin, {recursive:true,force:true}); });
const { suite, test: runTest, done, assert } = require('./assert-harness.cjs');
const d37Only = process.argv.includes('--code-review-d37-only');
const selections = process.argv.slice(2);
const nameFilter = selections[0]?.startsWith('--name=') ? selections[0].slice('--name='.length) : null;
if (selections.length > 1 || selections.length && !d37Only && !nameFilter)
  throw new Error('Unknown test selection');
let d37Selected = 0;
function test(name, callback) {
  const selected = name.startsWith('default hold guards phase architecture builders (');
  if (selected) d37Selected++;
  if (d37Only && !selected || nameFilter && !name.includes(nameFilter)) return;
  return runTest(name, callback);
}

const codexSessionEnv = Object.fromEntries(['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_CODE_ENTRYPOINT', 'SHIPYARD_RUNTIME', 'GSD_RUNTIME', 'SHIPYARD_GRAPH_DIR']
  .map((name) => [name, process.env[name]]));
for (const name of Object.keys(codexSessionEnv)) delete process.env[name];
process.on('exit', () => {
  for (const [name, value] of Object.entries(codexSessionEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const deliverDispatch = require('../../plugins/delivery-pipeline/scripts/deliver-dispatch.cjs');
const claudeHost = require('../../plugins/delivery-pipeline/scripts/claude-delivery-host.cjs');
const claudeInvestigationHost = require('../../plugins/delivery-pipeline/scripts/claude-investigation-host.cjs');
const { validateRequest } = claudeHost;
const claudeDecomposeHost = require('../../plugins/delivery-pipeline/scripts/claude-decompose-host.cjs');
const codexPlanningContextHost = require('../../plugins/delivery-pipeline/scripts/codex-planning-context-host.cjs');
const codexDeliveryHost = require('../../plugins/delivery-pipeline/scripts/codex-delivery-host.cjs');
const { validateArgs } = codexDeliveryHost;
const { parseRequest, REQUEST_SCHEMA: ROLE_REQUEST_SCHEMA } = require('../../plugins/delivery-pipeline/scripts/claude-role-host.cjs');
const { validateContextPacket } = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
const modelPolicy = require('../../plugins/delivery-pipeline/scripts/model-policy.cjs');
const prHygiene = require('../../plugins/delivery-pipeline/scripts/pr-hygiene.cjs');
const { COMMENT_POLICY_SENTENCE } = require('../../plugins/delivery-pipeline/scripts/comment-policy.cjs');

suite('deliver-dispatch — front-to-dispatch entry point');

function retainPlanningInput(f, input, planningRoot = f.root, repo = null) {
  return require('../fixtures/code-review/artifact-fixture.cjs').retainPlanningInput(f, input, planningRoot, repo);
}

function withOriginalPlanning(f) {
  const input = f.input;
  f.input = (...args) => retainPlanningInput(f, input(...args));
  return f;
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Deliver Dispatch Test');
  git(dir, 'config', 'user.email', 'deliver-dispatch@example.test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

function commitAll(dir, message) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

const PLAN_TEXT = [
  '---',
  'phase: 1',
  'plan: 1',
  'title: "Demo ticket"',
  'type: implementation',
  '---',
  '',
  '## Context (Reads)',
  '',
  '- `src/helper.js`',
  '',
  '## Acceptance criteria',
  '',
  '- it works',
  '',
  '## Verification commands',
  '',
  '- `node -e "1"`',
  '',
].join('\n');

function ticketRow(overrides = {}) {
  return {
    branch: 'ticket/T-01-01-demo',
    plan: '.planning/phases/01-demo/01-01-PLAN.md',
    type: 'implementation',
    phase: 1,
    risk: 'low',
    human_checkpoint: false,
    files: ['src/thing.js'],
    pr_base: 'main',
    repo: null,
    ...overrides,
  };
}

function writeShipyardManifest(root) {
  writeJson(path.join(root, 'plugins', 'delivery-pipeline', '.claude-plugin', 'plugin.json'), { name: 'shipyard' });
}

function shipyardFixture(id = 'T-01-01', prefix = 'shipyard-deliver-dispatch-sy-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  initRepo(root);
  writeShipyardManifest(root);
  writeJson(path.join(root, '.planning', 'graph', 'tickets.json'), { tickets: { [id]: ticketRow() } });
  writeJson(path.join(root, '.planning', 'graph', 'delivery-state.json'), { [id]: { ready: true } });
  fs.mkdirSync(path.join(root, '.planning', 'phases', '01-demo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'phases', '01-demo', '01-01-PLAN.md'), PLAN_TEXT);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'thing.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(root, 'src', 'helper.js'), 'module.exports = 2;\n');
  commitAll(root, 'demo: seed shipyard fixture');
  return { root, id, graphDir: path.join(root, '.planning', 'graph') };
}

function builderFixture(id = 'T-11-11') {
  const fixture = shipyardFixture(id);
  git(fixture.root, 'checkout', '-q', '-b', ticketRow().branch);
  writeJson(path.join(fixture.graphDir, 'delivery-state.json'), {
    [id]: { ready: true, status: 'pr-open', pr: 501, branch: ticketRow().branch, base: 'main' },
  });
  return fixture;
}

function planningBuilderFixture(invId = 'INV-43-15', prefix) {
  const fixture = shipyardFixture('T-43-15', prefix);
  const invPath = path.join(fixture.root, '.planning', 'investigations', invId);
  fs.mkdirSync(path.join(invPath, 'research'), { recursive: true });
  fs.mkdirSync(path.join(fixture.root, '.planning', 'architecture'), { recursive: true });
  fs.writeFileSync(path.join(invPath, 'PROBLEM.md'), '---\nadr: .planning/architecture/ADR-TEST.md\n---\n\n# Problem\n');
  fs.writeFileSync(path.join(invPath, 'RESEARCH-CONTRACT.md'), '# Research contract\n');
  fs.writeFileSync(path.join(invPath, 'DECISIONS.md'), '# Decisions\n');
  fs.writeFileSync(path.join(fixture.root, '.planning', 'architecture', 'ADR-TEST.md'), '# Planning ADR\n');
  fs.writeFileSync(path.join(fixture.root, '.planning', 'REQUIREMENTS.md'), '# Requirements\n');
  fs.writeFileSync(path.join(fixture.root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  writeJson(path.join(fixture.graphDir, 'tickets.json'), {
    tickets: { 'T-43-15': ticketRow({ phase: 43 }) },
  });
  return { ...fixture, invId, invPath };
}

function targetProjectFixture(id = 'T-02-02') {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-deliver-dispatch-tp-'));
  initRepo(projectRoot);
  fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'src', 'thing.js'), 'module.exports = 1;\n');
  fs.mkdirSync(path.join(projectRoot, '.planning', 'phases', '02-demo'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.planning', 'phases', '02-demo', '02-02-PLAN.md'), PLAN_TEXT);
  commitAll(projectRoot, 'demo: seed target project (no .planning tracked)');
  writeJson(path.join(projectRoot, '.planning', 'graph', 'tickets.json'), {
    tickets: { [id]: ticketRow({ branch: 'feat/demo-ticket', plan: '.planning/phases/02-demo/02-02-PLAN.md' }) },
  });
  writeJson(path.join(projectRoot, '.planning', 'graph', 'delivery-state.json'), { [id]: { ready: true } });

  const ticketWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-deliver-dispatch-tp-wt-'));
  initRepo(ticketWorktree);
  fs.writeFileSync(path.join(ticketWorktree, 'README.md'), '# ticket worktree\n');
  commitAll(ticketWorktree, 'demo: seed cross-repo ticket worktree');
  git(ticketWorktree, 'checkout', '-q', '-b', 'feat/demo-ticket');

  return { projectRoot, ticketWorktree, id, graphDir: path.join(projectRoot, '.planning', 'graph') };
}

function cleanup(...dirs) {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

const sharedStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-deliver-dispatch-state-'));
process.on('exit', () => fs.rmSync(sharedStateDir, { recursive: true, force: true }));

test('buildSignals ignores a critical flag on the row', () => {
  assert.deepEqual(deliverDispatch.buildSignals({ ...ticketRow(), critical: true }), { risk: 'low' });
});

test('Pitfall 1: ticket type never enters signals, and the row shape is accepted by the real resolver', () => {
  const row = ticketRow({ type: 'implementation' });
  const signals = deliverDispatch.buildSignals(row);
  assert.equal(Object.prototype.hasOwnProperty.call(signals, 'type'), false);
  assert.deepEqual(signals, { risk: 'low' });
  assert.deepEqual(modelPolicy.normalizeSignals(signals), { risk: 'low' });
});

test('build emits an arch-review request accepted by the Claude role host', async () => {
  const fixture = builderFixture();
  try {
    let output = '';
    const code = await deliverDispatch.main([
      'build', 'arch-review', fixture.id, '--runtime', 'claude', '--pr', '501',
    ], { write(value) { output += value; } }, { cwd: fixture.root, graphDir: fixture.graphDir });
    assert.equal(code, 0);
    const request = JSON.parse(output);
    const accepted = parseRequest(request);
    assert.equal(request.schema, ROLE_REQUEST_SCHEMA);
    assert.equal(accepted.role, 'arch-review');
    assert.equal(accepted.ticket, fixture.id);
    assert.equal(accepted.pr, 501);
    assert.equal(accepted.worktree, fs.realpathSync(fixture.root));
    assert.equal(Object.prototype.hasOwnProperty.call(request.signals || {}, 'type'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(request.signals || {}, 'model'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(request.signals || {}, 'effort'), false);
  } finally {
    cleanup(fixture.root);
  }
});

test('research and decomposition builders round-trip through both runtimes’ real validators', () => {
  const fixture = planningBuilderFixture();
  const graphFile = path.join(fixture.graphDir, 'tickets.json');
  const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
  graph.unrelated_large_metadata = 'bounded packet fixture '.repeat(4000);
  writeJson(graphFile, graph);
  const basePaths = ['PROBLEM.md', 'RESEARCH-CONTRACT.md', 'DECISIONS.md']
    .map((name) => fs.realpathSync(path.join(fixture.invPath, name)));
  basePaths.push(fs.realpathSync(path.join(fixture.graphDir, 'tickets.json')));
  const sourceRef = (file) => ({
    path: file,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  });
  const sourceRefs = basePaths.map(sourceRef);
  const decompositionRefs = [
    ...sourceRefs,
    sourceRef(fs.realpathSync(path.join(fixture.root, '.planning', 'architecture', 'ADR-TEST.md'))),
    sourceRef(fs.realpathSync(path.join(fixture.root, '.planning', 'REQUIREMENTS.md'))),
    sourceRef(fs.realpathSync(path.join(fixture.root, '.planning', 'ROADMAP.md'))),
  ];
  try {
    for (const [role, argv] of [
      ['research', ['research', fixture.invId]],
      ['decomposition', ['decomposition', fixture.invId, '--phase', '44']],
    ]) {
      for (const runtime of ['claude', 'codex']) {
        const request = deliverDispatch.build([...argv, '--runtime', runtime], {
          cwd: fixture.root,
          graphDir: fixture.graphDir,
        });
        let accepted;
        if (role === 'research' && runtime === 'claude') {
          accepted = validateRequest('investigation-research', request);
          assert.equal(accepted.workflow, 'investigation-research');
          assert.equal(request.scope.ticket, fixture.invId);
          assert.equal(request.scope.phase, 43);
          assert.deepEqual(request.args.lines.map((line) => line.id), ['system-state', 'alternatives', 'constraints', 'risks']);
          assert.equal(request.args.sourceRefs.length, 4);
          assert.deepEqual(request.args.sourceRefs, sourceRefs);
          assert.equal(request.args.contextPacketRequired, true);
          for (const line of request.args.lines) {
            assert.equal(Object.hasOwn(line, 'model'), false);
            assert.equal(Object.hasOwn(line, 'effort'), false);
            assert.equal(line.contextPacket.backlog.empty, true);
            assert.deepEqual(line.contextPacket.backlog.selected_ids, []);
            assert.ok(line.contextPacket.accounting.estimated_tokens <= line.contextPacket.accounting.soft_ceiling);
            assert.ok(line.contextPacket.optional_refs.some((ref) =>
              ref.path === '.planning/graph/tickets.json' && ref.content_omitted));
            validateContextPacket(line.contextPacket, {
              role: 'research', subject: `${fixture.invId}:${line.id}`,
              root: fixture.root, sourceRevision: git(fixture.root, 'rev-parse', 'HEAD'),
              policyHash: modelPolicy.POLICY_HASH,
            });
          }
          const cliArgs = claudeInvestigationHost.resolveResearchSelections(request.args, fixture.root);
          assert.equal(cliArgs.lines.length, 4);
          assert.ok(cliArgs.lines.every((line) => typeof line.model === 'string' && typeof line.effort === 'string'));
        } else if (role === 'decomposition' && runtime === 'claude') {
          accepted = claudeDecomposeHost.canonicalRequest(request);
          assert.equal(accepted.role, 'gsd-planner');
          assert.equal(accepted.phase, 44);
          assert.equal(accepted.worktree, fs.realpathSync(fixture.root));
          for (const source of decompositionRefs) {
            assert.ok(request.prompt.includes(source.path));
            assert.ok(request.prompt.includes(source.sha256));
          }
        } else if (role === 'research') {
          const { scope: _scope, ...launch } = request;
          accepted = codexDeliveryHost.validateArgs(launch);
          assert.equal(accepted.request.role, 'research');
          assert.deepEqual(request.context.investigation.lines.map((line) => line.id),
            ['system-state', 'alternatives', 'constraints', 'risks']);
          assert.equal(request.context.contextPacketRequired, true);
          validateContextPacket(request.context.contextPacket, {
            role: 'research', subject: fixture.invId, root: fixture.root,
            sourceRevision: git(fixture.root, 'rev-parse', 'HEAD'), policyHash: modelPolicy.POLICY_HASH,
          });
          fs.appendFileSync(path.join(fixture.invPath, 'PROBLEM.md'), 'Changed after build.\n');
          assert.throws(() => validateContextPacket(request.context.contextPacket), /changed after packet construction/);
          fs.writeFileSync(path.join(fixture.invPath, 'PROBLEM.md'), '---\nadr: .planning/architecture/ADR-TEST.md\n---\n\n# Problem\n');
        } else {
          const { scope: _scope, ...launch } = request;
          accepted = codexPlanningContextHost.requestValue(launch, { worktreePath: fixture.root });
          assert.equal(accepted.gsd_role, 'gsd-planner');
          assert.equal(accepted.contextPacketRequired, true);
          assert.equal(accepted.sourceRevision, git(fixture.root, 'rev-parse', 'HEAD'));
          assert.ok(accepted.contextPacket.required_refs.some((ref) => ref.path === '.planning/architecture/ADR-TEST.md'));
          assert.equal(accepted.contextPacket.backlog.empty, true);
          assert.ok(accepted.contextPacket.accounting.estimated_tokens <= accepted.contextPacket.accounting.soft_ceiling);
          assert.ok(accepted.contextPacket.optional_refs.some((ref) =>
            ref.path === '.planning/graph/tickets.json' && ref.content_omitted));
          validateContextPacket(accepted.contextPacket, {
            role: 'decomposition', subject: accepted.subject, root: fixture.root,
            sourceRevision: accepted.sourceRevision, policyHash: modelPolicy.POLICY_HASH,
          });
          fs.appendFileSync(path.join(fixture.root, '.planning', 'architecture', 'ADR-TEST.md'), 'Changed after build.\n');
          assert.throws(() => codexPlanningContextHost.requestValue(launch, { worktreePath: fixture.root }),
            /changed after packet construction/);
          fs.writeFileSync(path.join(fixture.root, '.planning', 'architecture', 'ADR-TEST.md'), '# Planning ADR\n');
          for (const source of decompositionRefs) {
            assert.ok(request.prompt.includes(source.path));
            assert.ok(request.prompt.includes(source.sha256));
          }
        }
        assert.ok(accepted);
        if (role === 'research' && runtime === 'codex') {
          assert.equal(Object.hasOwn(request, 'model'), false);
          assert.equal(Object.hasOwn(request, 'effort'), false);
        }
      }
    }
  } finally {
    cleanup(fixture.root);
  }
});

// @contract: planning builders work with no graph; a graph that is named or exists but is wrong still refuses.
function graphlessFixture(invId = 'INV-001-first') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-graphless-')));
  initRepo(root);
  fs.writeFileSync(path.join(root, 'README.md'), '# Target project\n');
  commitAll(root, 'initial');
  const invPath = path.join(root, '.planning', 'investigations', invId);
  fs.mkdirSync(path.join(invPath, 'research'), { recursive: true });
  fs.mkdirSync(path.join(root, '.planning', 'architecture'), { recursive: true });
  fs.writeFileSync(path.join(invPath, 'PROBLEM.md'), '---\nadr: .planning/architecture/ADR-TEST.md\n---\n\n# Problem\n');
  fs.writeFileSync(path.join(invPath, 'RESEARCH-CONTRACT.md'), '# Research contract\n');
  fs.writeFileSync(path.join(invPath, 'DECISIONS.md'), '# Decisions\n');
  fs.writeFileSync(path.join(root, '.planning', 'architecture', 'ADR-TEST.md'), '# Planning ADR\n');
  return { root, invId, invPath };
}

// @contract: graph resolution reads process.cwd() as well as the cwd option, so these tests chdir to match the CLI.
function withoutGraphEnv(run) {
  const saved = process.env.SHIPYARD_GRAPH_DIR;
  const originalCwd = process.cwd();
  delete process.env.SHIPYARD_GRAPH_DIR;
  process.chdir(os.tmpdir());
  try { return run(); } finally {
    process.chdir(originalCwd);
    if (saved !== undefined) process.env.SHIPYARD_GRAPH_DIR = saved;
  }
}

test('research and decomposition build with no graph and pass both runtimes’ real validators', () => withoutGraphEnv(() => {
  const fixture = graphlessFixture();
  try {
    process.chdir(fixture.root);
    assert.equal(fs.existsSync(path.join(fixture.root, '.planning', 'graph')), false);
    const revision = git(fixture.root, 'rev-parse', 'HEAD');
    for (const runtime of ['claude', 'codex']) {
      const research = deliverDispatch.build(['research', fixture.invId, '--runtime', runtime], { cwd: fixture.root });
      const refPaths = runtime === 'claude'
        ? research.args.sourceRefs.map((ref) => ref.path)
        : research.context.contextPacket.required_refs.concat(research.context.contextPacket.optional_refs)
          .map((ref) => ref.path);
      assert.ok(refPaths.every((file) => !file.endsWith('tickets.json')), `${runtime} research must not name a graph`);
      assert.equal(research.scope.phase, 1);
      assert.equal(research.scope.worktree, fixture.root);
      if (runtime === 'claude') {
        assert.equal(validateRequest('investigation-research', research).workflow, 'investigation-research');
        assert.equal(research.args.sourceRefs.length, 3);
        for (const line of research.args.lines) {
          validateContextPacket(line.contextPacket, {
            role: 'research', subject: `${fixture.invId}:${line.id}`, root: fixture.root,
            sourceRevision: revision, policyHash: modelPolicy.POLICY_HASH,
          });
        }
      } else {
        const { scope: _scope, ...launch } = research;
        assert.equal(codexDeliveryHost.validateArgs(launch).request.role, 'research');
        validateContextPacket(research.context.contextPacket, {
          role: 'research', subject: fixture.invId, root: fixture.root,
          sourceRevision: revision, policyHash: modelPolicy.POLICY_HASH,
        });
      }

      const decomposition = deliverDispatch.build(['decomposition', fixture.invId, '--phase', '1', '--runtime', runtime],
        { cwd: fixture.root });
      assert.equal(JSON.stringify(decomposition).includes('tickets.json'), false);
      if (runtime === 'claude') {
        assert.equal(claudeDecomposeHost.canonicalRequest(decomposition).phase, 1);
        assert.ok(decomposition.prompt.includes('.planning/architecture/ADR-TEST.md'));
      } else {
        const { scope: _scope, ...launch } = decomposition;
        const accepted = codexPlanningContextHost.requestValue(launch, { worktreePath: fixture.root });
        assert.ok(accepted.contextPacket.required_refs.some((ref) => ref.path === '.planning/architecture/ADR-TEST.md'));
      }
    }
    const phased = deliverDispatch.build(['research', fixture.invId, '--runtime', 'claude', '--phase', '3'], { cwd: fixture.root });
    assert.equal(phased.scope.phase, 3);
    assert.equal(fs.existsSync(path.join(fixture.root, '.planning', 'graph')), false);
  } finally {
    cleanup(fixture.root);
  }
}));

test('graph-less planning build resolves the owning repository from a linked worktree', () => withoutGraphEnv(() => {
  const fixture = graphlessFixture('INV-002-linked');
  const linked = path.join(os.tmpdir(), `deliver-graphless-linked-${process.pid}`);
  try {
    git(fixture.root, 'worktree', 'add', '-q', '--detach', linked);
    process.chdir(linked);
    const request = deliverDispatch.build(['research', fixture.invId, '--runtime', 'claude'], { cwd: linked });
    assert.equal(request.scope.worktree, fixture.root);
    assert.equal(request.scope.phase, 1);
  } finally {
    cleanup(linked, fixture.root);
  }
}));

test('a planning build in a linked project worktree uses its own .planning, graph-less or with its own graph', () => withoutGraphEnv(() => {
  const fixture = graphlessFixture('INV-004-project');
  const linked = path.join(os.tmpdir(), `deliver-project-linked-${process.pid}`);
  try {
    writeJson(path.join(fixture.root, '.planning', 'graph', 'tickets.json'), { tickets: { 'T-01-01': ticketRow() } });
    git(fixture.root, 'worktree', 'add', '-q', '-b', 'project/next', linked);
    for (const dir of ['investigations', 'architecture']) {
      fs.cpSync(path.join(fixture.root, '.planning', dir), path.join(linked, '.planning', dir), { recursive: true });
    }
    const realLinked = fs.realpathSync(linked);
    process.chdir(linked);
    const graphless = deliverDispatch.build(['research', fixture.invId, '--runtime', 'claude'], { cwd: linked });
    assert.equal(graphless.scope.worktree, realLinked);
    writeJson(path.join(linked, '.planning', 'graph', 'tickets.json'), {
      tickets: { 'T-02-01': ticketRow({ branch: 'ticket/T-02-01-new', phase: 2 }) },
    });
    const owned = deliverDispatch.build(['research', fixture.invId, '--runtime', 'claude'], { cwd: linked });
    assert.equal(owned.scope.worktree, realLinked);
  } finally {
    cleanup(linked, fixture.root);
  }
}));

test('graph-less fallback does not relax a graph that was named or that exists but is wrong', () => withoutGraphEnv(() => {
  const fixture = graphlessFixture('INV-003-strict');
  try {
    process.chdir(fixture.root);
    const missing = path.join(fixture.root, 'elsewhere', 'graph');
    assert.throws(() => deliverDispatch.build(['research', fixture.invId], { cwd: fixture.root, graphDir: missing }),
      (error) => error.code === 'BUILD_REFUSED' && /canonical ticket graph is unavailable/.test(error.message));
    process.env.SHIPYARD_GRAPH_DIR = missing;
    try {
      assert.throws(() => deliverDispatch.build(['research', fixture.invId], { cwd: fixture.root }),
        (error) => error.code === 'BUILD_REFUSED' && /canonical ticket graph is unavailable/.test(error.message));
    } finally { delete process.env.SHIPYARD_GRAPH_DIR; }
    const graphDir = path.join(fixture.root, '.planning', 'graph');
    writeJson(path.join(graphDir, 'tickets.json'), { tickets: {} });
    commitAll(fixture.root, 'graph');
    assert.throws(() => deliverDispatch.build(['research', fixture.invId, '--runtime', 'claude'], { cwd: fixture.root }),
      (error) => error.code === 'BUILD_REFUSED' && /no positive phase/.test(error.message));
  } finally {
    cleanup(fixture.root);
  }
}));

test('the decomposition builder carries the ADR path to both runtimes and refuses an investigation with no linked ADR', () => {
  const fixture = planningBuilderFixture('INV-43-17');
  try {
    for (const runtime of ['claude', 'codex']) {
      const request = deliverDispatch.build(['decomposition', fixture.invId, '--phase', '44', '--runtime', runtime],
        { cwd: fixture.root, graphDir: fixture.graphDir });
      assert.equal(request.adr, '.planning/architecture/ADR-TEST.md', runtime);
    }
    fs.writeFileSync(path.join(fixture.invPath, 'PROBLEM.md'), '# Problem\n');
    assert.throws(() => deliverDispatch.build(['decomposition', fixture.invId, '--phase', '44', '--runtime', 'claude'],
      { cwd: fixture.root, graphDir: fixture.graphDir }),
    (error) => error.code === 'BUILD_REFUSED' && /link its accepted ADR/.test(error.message));
  } finally {
    cleanup(fixture.root);
  }
});

test('planning builders preserve context with distinct fresh run ids and missing PROBLEM.md exits 2', () => {
  const fixture = planningBuilderFixture('INV-43-16');
  const args = ['research', fixture.invId, '--runtime', 'codex'];
  try {
    const first = deliverDispatch.build(args, { cwd: fixture.root, graphDir: fixture.graphDir });
    const second = deliverDispatch.build(args, { cwd: fixture.root, graphDir: fixture.graphDir });
    assert.notEqual(second.scope.run_id, first.scope.run_id);
    assert.match(first.scope.run_id, /^deliver-build-research-[a-f0-9-]{36}$/);
    assert.deepEqual({ ...second, scope: { ...second.scope, run_id: first.scope.run_id } }, first);
    const claudeFirst = deliverDispatch.build(['research', fixture.invId, '--runtime', 'claude'],
      { cwd: fixture.root, graphDir: fixture.graphDir });
    const claudeSecond = deliverDispatch.build(['research', fixture.invId, '--runtime', 'claude'],
      { cwd: fixture.root, graphDir: fixture.graphDir });
    assert.notEqual(claudeSecond.scope.run_id, claudeFirst.scope.run_id);
    fs.rmSync(path.join(fixture.invPath, 'PROBLEM.md'));
    const result = spawnSync(process.execPath, [
      path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/deliver-dispatch.cjs'),
      'build', ...args,
    ], {
      cwd: fixture.root,
      encoding: 'utf8',
      env: { ...process.env, SHIPYARD_GRAPH_DIR: fixture.graphDir },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /PROBLEM\.md/);
    const invalid = spawnSync(process.execPath, [
      path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/deliver-dispatch.cjs'),
      'build', 'research', 'not-an-investigation',
    ], {
      cwd: fixture.root,
      encoding: 'utf8',
      env: { ...process.env, SHIPYARD_GRAPH_DIR: fixture.graphDir },
    });
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /not-an-investigation/);
  } finally {
    cleanup(fixture.root);
  }
});

test('Codex arch-review builder delegates context and signals to its trusted host', () => {
  const fixture = builderFixture('T-12-12');
  try {
    const shape = validateArgs({ role: 'arch-review', signals: {}, context: {} });
    assert.equal(shape.request.role, 'arch-review');
    assert.equal(shape.request.context.prompt, undefined);
    const request = deliverDispatch.build(['arch-review', fixture.id, '--runtime', 'codex', '--pr', '501'], {
      cwd: fixture.root, graphDir: fixture.graphDir,
    });
    assert.equal(request.role, 'arch-review');
    assert.equal(request.scope.ticket, fixture.id);
    assert.equal(request.graph_dir, fs.realpathSync(fixture.graphDir));
    assert.deepEqual(request.context, {});
    assert.deepEqual(request.signals, {});
    const relativeGraph = deliverDispatch.build(['arch-review', fixture.id, '--runtime', 'codex',
      '--pr', '501', '--graph', '.planning/graph'], { cwd: fixture.root, graphDir: fixture.graphDir });
    assert.equal(relativeGraph.graph_dir, fs.realpathSync(fixture.graphDir));
    const cli = spawnSync(process.execPath, [path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/deliver-dispatch.cjs'), 'build', 'arch-review', fixture.id,
      '--runtime', 'codex', '--pr', '501', '--graph', fixture.graphDir], {
      cwd: fixture.root, encoding: 'utf8', env: { ...process.env, SHIPYARD_GRAPH_DIR: fixture.graphDir },
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).scope.ticket, fixture.id);
    assert.throws(() => deliverDispatch.build(['arch-review', fixture.id, '--runtime', 'codex', '--pr', '502'], {
      cwd: fixture.root, graphDir: fixture.graphDir,
    }), /PR differs/);
  } finally {
    cleanup(fixture.root);
  }
});

test('Claude fix builders carry the recorded scope extension and refuse a corrupt record', () => {
  const { addScopeExtension } = require('../../plugins/delivery-pipeline/scripts/graph-dir.cjs');
  const fixture = builderFixture('T-14-14');
  const failureFile = path.join(fixture.root, 'failure.log');
  fs.writeFileSync(failureFile, 'failing test output\n');
  const run = () => deliverDispatch.build(['ci-fix', fixture.id, '--runtime', 'claude', '--pr', '501',
    '--failure-file', failureFile], { cwd: fixture.root, graphDir: fixture.graphDir });
  try {
    const runCodex = () => deliverDispatch.build(['ci-fix', fixture.id, '--runtime', 'codex', '--pr', '501',
      '--failure-file', failureFile], { cwd: fixture.root, graphDir: fixture.graphDir });
    assert.deepStrictEqual(run().args.prs[0].files_modified, ['src/thing.js']);
    assert.strictEqual('files_modified' in runCodex().context, false);
    addScopeExtension(fixture.graphDir, fixture.id, ['src/extra.js']);
    assert.deepStrictEqual(run().args.prs[0].files_modified, ['src/thing.js', 'src/extra.js']);
    assert.strictEqual('files_modified' in runCodex().context, false);
    fs.writeFileSync(path.join(fixture.graphDir, 'scope-extensions.json'), '{');
    assert.throws(run, /scope-extensions\.json/);
  } finally {
    cleanup(fixture.root);
  }
});

test('fix builders emit host-bound requests after checking evidence paths and digests', () => {
  const fixture = builderFixture('T-13-13');
  const failureFile = path.join(fixture.root, 'failure.log');
  const reviewFile = path.join(fixture.root, 'review.md');
  fs.writeFileSync(failureFile, 'failing test output\n');
  fs.writeFileSync(reviewFile, 'review thread evidence\n');
  const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  try {
    for (const runtime of ['claude', 'codex']) {
      for (const [role, flag, evidence, key] of [
        ['ci-fix', '--failure-file', failureFile, 'failureEvidence'],
        ['review-fix', '--review-file', reviewFile, 'reviewEvidence'],
      ]) {
        if (runtime === 'codex') {
          const shape = validateArgs({ role, signals: {}, context: { evidence_path: evidence, evidence_sha256: digest(evidence) } });
          assert.equal(shape.request.role, role);
        }
        const built = deliverDispatch.build([role, fixture.id, '--runtime', runtime, '--pr', '501', flag, evidence], {
          cwd: fixture.root, graphDir: fixture.graphDir,
        });
        if (runtime === 'claude') {
          const entry = built.args.prs[0];
          assert.equal(entry[key].path, fs.realpathSync(evidence));
          assert.equal(entry[key].sha256, digest(evidence));
          assert.equal(built.graph_dir, fs.realpathSync(fixture.graphDir));
          assert.equal(entry.expected_head, git(fixture.root, 'rev-parse', 'HEAD'));
          assert.equal(entry.plan_sha256, crypto.createHash('sha256').update(PLAN_TEXT).digest('hex'));
          assert.equal(entry.needsReviewFix, role === 'review-fix');
          assert.equal(entry.needsCiFix, role === 'ci-fix');
          continue;
        }
        assert.equal(built.role, role);
        assert.equal(built.context.prompt, undefined);
        assert.equal(built.context.evidence_sha256, digest(evidence));
      }
    }
  } finally {
    cleanup(fixture.root);
  }
});

test('CI repair build supports a graph-only project and refuses a broken checkout', () => {
  const fixture = builderFixture('T-13-13');
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-graph-only-'));
  try {
    fs.cpSync(path.join(fixture.root, '.planning'), path.join(project, '.planning'), { recursive: true });
    const graphDir = path.join(project, '.planning', 'graph');
    const evidence = path.join(fixture.root, 'failure.log');
    fs.writeFileSync(evidence, 'failing test output\n');
    const args = ['ci-fix', fixture.id, '--runtime', 'codex', '--pr', '501', '--failure-file', evidence];
    const build = () => deliverDispatch.build(args, { cwd: fixture.root, graphDir });
    assert.equal(build().graph_dir, fs.realpathSync(graphDir));
    assert.throws(() => deliverDispatch.build([...args, '--graph', graphDir, '--duty', 'forged'],
      { cwd: fixture.root }), /duty requires its explicit protected graph/);
    fs.writeFileSync(path.join(project, '.git'), 'gitdir: missing\n');
    const probe = spawnSync('git', ['-C', project, 'rev-parse', '--git-common-dir']);
    assert.equal(probe.status, 128, 'Git must reject the invalid gitfile');
    assert.throws(build);
  } finally {
    cleanup(fixture.root, project);
  }
});

test('build exits 2 and names --failure-file when CI evidence is missing', () => {
  const fixture = builderFixture('T-14-14');
  try {
    const script = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/deliver-dispatch.cjs');
    const options = {
      cwd: fixture.root,
      encoding: 'utf8',
      env: { ...process.env, SHIPYARD_GRAPH_DIR: fixture.graphDir },
    };
    const absentFlag = spawnSync(process.execPath, [script, 'build', 'ci-fix', fixture.id,
      '--runtime', 'claude', '--pr', '501'], options);
    const missingFile = spawnSync(process.execPath, [script, 'build', 'ci-fix', fixture.id,
      '--runtime', 'claude', '--pr', '501', '--failure-file', 'missing.log'], options);
    assert.equal(absentFlag.status, 2);
    assert.match(absentFlag.stderr, /--failure-file/);
    assert.equal(missingFile.status, 2);
    assert.match(missingFile.stderr, /--failure-file file is unavailable/);
  } finally {
    cleanup(fixture.root);
  }
});

test('both CI builders refuse outside-worktree and empty evidence before emitting a request', () => {
  const fixture = builderFixture('T-14-15');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-outside-evidence-'));
  const outside = path.join(outsideDir, 'failure.log');
  const empty = path.join(fixture.root, 'empty.log');
  fs.writeFileSync(outside, 'failure\n');
  fs.writeFileSync(empty, '');
  try {
    for (const runtime of ['claude', 'codex']) {
      for (const file of [outside, empty]) {
        assert.throws(() => deliverDispatch.build(['ci-fix', fixture.id, '--runtime', runtime,
          '--pr', '501', '--failure-file', file], { cwd: fixture.root, graphDir: fixture.graphDir }),
        /failure-file.*(?:inside.*worktree|nonempty)/);
      }
    }
  } finally { cleanup(fixture.root, outsideDir); }
});

test('Pitfall 2: planPath satisfies the canonical-plan formula regardless of process.cwd()', async () => {
  const fixture = shipyardFixture();
  try {
    let captured;
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        const requestFile = spawnArgs[spawnArgs.indexOf('--request-file') + 1];
        captured = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    const expectedPlanPath = path.resolve(fs.realpathSync(fixture.graphDir), '..', '..', ticketRow().plan);
    assert.equal(captured.args.tickets[0].planPath, expectedPlanPath);
    assert.notEqual(path.resolve(fs.realpathSync(fixture.graphDir), '..', '..'), process.cwd());
  } finally {
    cleanup(fixture.root);
  }
});

test('D-43: a Shipyard-shaped fixture resolves the worktree graph and plan exactly as today', async () => {
  const fixture = shipyardFixture();
  try {
    let captured;
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        const requestFile = spawnArgs[spawnArgs.indexOf('--request-file') + 1];
        captured = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(captured.args.tickets[0].branch, ticketRow().branch);
    assert.equal(captured.args.tickets[0].worktreePath, fs.realpathSync(fixture.root));
    assert.equal(Object.prototype.hasOwnProperty.call(captured.args, 'prBodyGuide'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured.args, 'deliveryRulesHint'), false);
    const valid = validateRequest('executors', captured);
    assert.equal(valid.hostScope.ticket, fixture.id);
    const packet = captured.args.tickets[0].contextPacket;
    const validated = validateContextPacket(packet, {
      root: fs.realpathSync(fixture.root), role: 'executor', subject: fixture.id, policyHash: modelPolicy.POLICY_HASH,
    });
    assert.ok(validated.required_refs.some((ref) => ref.path === '.planning/phases/01-demo/01-01-PLAN.md'));
    assert.ok(validated.required_refs.some((ref) => ref.path === 'src/helper.js'));
  } finally {
    cleanup(fixture.root);
  }
});

test('launch carries the recorded scope extension in the packet and refuses a corrupt record', async () => {
  const { addScopeExtension } = require('../../plugins/delivery-pipeline/scripts/graph-dir.cjs');
  const fixture = shipyardFixture();
  try {
    const graphDir = path.join(fixture.root, '.planning', 'graph');
    addScopeExtension(graphDir, fixture.id, ['src/extra.js']);
    let captured;
    const options = {
      cwd: fixture.root,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        captured = JSON.parse(fs.readFileSync(spawnArgs[spawnArgs.indexOf('--request-file') + 1], 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    };
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], options);
    assert.deepStrictEqual(captured.args.tickets[0].contextPacket.immutable_scope.files_modified,
      ['src/thing.js', 'src/extra.js']);
    captured = null;
    fs.writeFileSync(path.join(graphDir, 'scope-extensions.json'), '{');
    await assert.rejects(deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'],
      options), /scope-extensions\.json/);
    assert.strictEqual(captured, null);
  } finally {
    cleanup(fixture.root);
  }
});

test('an explicit canonical project graph overrides stale ticket-branch state', async () => {
  const fixture = shipyardFixture();
  const linked = path.join(fixture.root, '..', `${path.basename(fixture.root)}-ticket`);
  try {
    git(fixture.root, 'branch', ticketRow().branch);
    git(fixture.root, 'worktree', 'add', '-q', linked, ticketRow().branch);
    writeJson(path.join(linked, '.planning', 'graph', 'delivery-state.json'), {
      [fixture.id]: { ready: false },
    });
    commitAll(linked, 'ticket: retain an older board');
    let captured;
    await deliverDispatch.launch([
      '--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor', '--graph-dir', fixture.graphDir,
    ], {
      cwd: linked,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        captured = JSON.parse(fs.readFileSync(spawnArgs[spawnArgs.indexOf('--request-file') + 1], 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(captured.args.tickets[0].worktreePath, fs.realpathSync(linked));
    assert.equal(captured.args.tickets[0].planPath,
      path.join(fs.realpathSync(fixture.root), ticketRow().plan));
  } finally {
    try { git(fixture.root, 'worktree', 'remove', '--force', linked); } catch {}
    cleanup(fixture.root, linked);
  }
});

test('a launch from a linked worktree without --graph-dir resolves and passes on the main checkout graph', async () => {
  const fixture = shipyardFixture();
  const linked = path.join(fixture.root, '..', `${path.basename(fixture.root)}-ticket`);
  const saved = process.env.SHIPYARD_GRAPH_DIR;
  delete process.env.SHIPYARD_GRAPH_DIR;
  try {
    git(fixture.root, 'branch', ticketRow().branch);
    git(fixture.root, 'worktree', 'add', '-q', linked, ticketRow().branch);
    assert.equal(fs.existsSync(path.join(linked, '.planning', 'graph', 'tickets.json')), true);
    let env;
    const result = await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: linked,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs, spawnOptions) {
        env = spawnOptions.env;
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(env.SHIPYARD_GRAPH_DIR, fs.realpathSync(fixture.graphDir));
    assert.equal(result.ticket, fixture.id);
  } finally {
    if (saved !== undefined) process.env.SHIPYARD_GRAPH_DIR = saved;
    try { git(fixture.root, 'worktree', 'remove', '--force', linked); } catch {}
    cleanup(fixture.root, linked);
  }
});

test('D-43: a target-project fixture resolves the project graph, and its packet has no .planning ref', async () => {
  const fixture = targetProjectFixture();
  try {
    let captured;
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor', '--graph-dir', fixture.graphDir], {
      cwd: fixture.ticketWorktree,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        const requestFile = spawnArgs[spawnArgs.indexOf('--request-file') + 1];
        captured = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    const entry = captured.args.tickets[0];
    const expectedSha256 = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(fixture.projectRoot, '.planning', 'phases', '02-demo', '02-02-PLAN.md'))).digest('hex');
    assert.equal(entry.planSha256, expectedSha256);
    assert.equal(entry.planPath, path.resolve(fs.realpathSync(fixture.projectRoot), '.planning', 'phases', '02-demo', '02-02-PLAN.md'));
    const packet = entry.contextPacket;
    assert.equal(packet.required_refs.length, 0);
    assert.equal(packet.role_context.planSha256, expectedSha256);
    const validated = validateContextPacket(packet, {
      root: fs.realpathSync(fixture.ticketWorktree), role: 'executor', subject: fixture.id, policyHash: modelPolicy.POLICY_HASH,
    });
    assert.equal(validated.required_refs.some((ref) => ref.path.includes('.planning')), false);
    assert.equal(captured.args.prBodyGuide, prHygiene.NEUTRAL_PR_BODY_GUIDE);
    assert.equal(captured.args.deliveryRulesHint, prHygiene.NEUTRAL_DELIVERY_RULES_HINT);
  } finally {
    cleanup(fixture.projectRoot, fixture.ticketWorktree);
  }
});

test('D-43: a --graph-dir copy inside a linked worktree refuses GRAPH_NOT_CANONICAL', async () => {
  const fixture = targetProjectFixture('T-03-03');
  const linked = path.join(fixture.projectRoot, '..', `${path.basename(fixture.projectRoot)}-linked`);
  try {
    git(fixture.projectRoot, 'branch', 'linked-branch');
    git(fixture.projectRoot, 'worktree', 'add', '-q', linked, 'linked-branch');
    const copyDir = path.join(linked, '.planning', 'graph');
    writeJson(path.join(copyDir, 'tickets.json'), { tickets: { [fixture.id]: ticketRow() } });
    await assert.rejects(
      () => deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor', '--graph-dir', copyDir], {
        cwd: linked,
        stateDir: sharedStateDir,
      }),
      (error) => error.code === 'GRAPH_NOT_CANONICAL',
    );
  } finally {
    cleanup(fixture.projectRoot, fixture.ticketWorktree, linked);
  }
});

function projectWorktreeFixture() {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-deliver-dispatch-pw-')));
  initRepo(projectRoot);
  fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'src', 'thing.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(projectRoot, 'src', 'helper.js'), 'module.exports = 2;\n');
  commitAll(projectRoot, 'demo: seed project');
  writeJson(path.join(projectRoot, '.planning', 'graph', 'tickets.json'), { tickets: { 'T-01-01': ticketRow() } });
  const linked = `${projectRoot}-project`;
  git(projectRoot, 'worktree', 'add', '-q', '-b', 'project/next', linked);
  const id = 'T-05-01';
  const branch = 'ticket/T-05-01-demo';
  const plan = '.planning/phases/05-demo/05-01-PLAN.md';
  fs.mkdirSync(path.join(linked, '.planning', 'phases', '05-demo'), { recursive: true });
  fs.writeFileSync(path.join(linked, plan), PLAN_TEXT);
  const graphDir = path.join(linked, '.planning', 'graph');
  writeJson(path.join(graphDir, 'tickets.json'), { tickets: { [id]: ticketRow({ branch, plan, phase: 5 }) } });
  writeJson(path.join(graphDir, 'delivery-state.json'), { [id]: { ready: true } });
  const ticketWorktree = `${projectRoot}-ticket`;
  git(projectRoot, 'worktree', 'add', '-q', '-b', branch, ticketWorktree);
  return { projectRoot, linked, ticketWorktree, id, plan, graphDir };
}

test('a ticket worktree of a linked project worktree graph resolves main by default and launches on --graph-dir', async () => {
  const fixture = projectWorktreeFixture();
  const saved = process.env.SHIPYARD_GRAPH_DIR;
  delete process.env.SHIPYARD_GRAPH_DIR;
  try {
    await assert.rejects(
      () => deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
        cwd: fixture.ticketWorktree,
        stateDir: sharedStateDir,
      }),
      (error) => error.code === 'UNKNOWN_TICKET' && /linked project worktree/.test(error.message),
    );
    let env;
    let captured;
    await deliverDispatch.launch([
      '--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor', '--graph-dir', fixture.graphDir,
    ], {
      cwd: fixture.ticketWorktree,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs, spawnOptions) {
        env = spawnOptions.env;
        captured = JSON.parse(fs.readFileSync(spawnArgs[spawnArgs.indexOf('--request-file') + 1], 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(env.SHIPYARD_GRAPH_DIR, fs.realpathSync(fixture.graphDir));
    assert.equal(captured.args.tickets[0].planPath, path.join(fs.realpathSync(fixture.linked), fixture.plan));
  } finally {
    if (saved !== undefined) process.env.SHIPYARD_GRAPH_DIR = saved;
    cleanup(fixture.projectRoot, fixture.linked, fixture.ticketWorktree);
  }
});

test('a launch standing in the linked project worktree auto-resolves its own untracked graph', async () => {
  const fixture = projectWorktreeFixture();
  const saved = process.env.SHIPYARD_GRAPH_DIR;
  delete process.env.SHIPYARD_GRAPH_DIR;
  try {
    let env;
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.linked,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs, spawnOptions) {
        env = spawnOptions.env;
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(env.SHIPYARD_GRAPH_DIR, fs.realpathSync(fixture.graphDir));
  } finally {
    if (saved !== undefined) process.env.SHIPYARD_GRAPH_DIR = saved;
    cleanup(fixture.projectRoot, fixture.linked, fixture.ticketWorktree);
  }
});

test('a --graph-dir naming nothing refuses GRAPH_UNRESOLVED', async () => {
  const fixture = targetProjectFixture('T-04-04');
  const emptyGraphDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-deliver-dispatch-empty-'));
  try {
    await assert.rejects(
      () => deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor', '--graph-dir', emptyGraphDir], {
        cwd: fixture.ticketWorktree,
        stateDir: sharedStateDir,
      }),
      (error) => error.code === 'GRAPH_UNRESOLVED',
    );
  } finally {
    cleanup(fixture.projectRoot, fixture.ticketWorktree, emptyGraphDir);
  }
});

test('build drift-check derives the whole drift request from the ticket row for both runtimes', () => {
  const fixture = builderFixture('T-12-12');
  try {
    const claude = deliverDispatch.build(['drift-check', fixture.id, '--runtime', 'claude'], { cwd: fixture.root });
    const accepted = validateRequest('drift-gate', claude);
    assert.equal(accepted.workflow, 'drift-gate');
    assert.equal(claude.scope.ticket, fixture.id);
    assert.equal(claude.scope.phase, 1);
    assert.equal(claude.args.tickets[0].baseRef, 'main');
    assert.equal(claude.args.baseRef, 'main');
    assert.equal(claude.args.graphDir, fs.realpathSync(fixture.graphDir));
    assert.equal(claude.args.tickets[0].worktreePath, fs.realpathSync(fixture.root));
    assert.ok(claude.args.tickets[0].model && claude.args.tickets[0].effort);
    const codex = deliverDispatch.build(['drift-check', fixture.id, '--runtime', 'codex'], { cwd: fixture.root });
    assert.equal(codex.role, 'drift-check');
    assert.equal(codex.scope.phase, 1);
    assert.equal(codex.context.plan_sha256, crypto.createHash('sha256').update(PLAN_TEXT).digest('hex'));
    assert.equal(codex.graph_dir, fs.realpathSync(fixture.graphDir));
    const requestFile = path.join(fixture.root, 'drift-request.json');
    writeJson(requestFile, codex);
    const parsed = codexDeliveryHost.readRequestFile(requestFile);
    assert.equal(parsed.graphDir, codex.graph_dir);
    assert.equal(parsed.launch.role, 'drift-check');
    assert.throws(() => deliverDispatch.build(['drift-check', fixture.id, '--pr', '5'], { cwd: fixture.root }),
      (error) => error.code === 'BUILD_REFUSED' && error.field === '--pr');
  } finally {
    cleanup(fixture.root);
  }
});

test('build drift-check for Codex binds a linked project worktree graph the host request reader accepts', () => {
  const fixture = projectWorktreeFixture();
  try {
    const request = deliverDispatch.build(['drift-check', fixture.id, '--runtime', 'codex', '--graph', fixture.graphDir],
      { cwd: fixture.ticketWorktree });
    assert.equal(request.graph_dir, fs.realpathSync(fixture.graphDir));
    assert.equal(request.scope.worktree, fs.realpathSync(fixture.ticketWorktree));
    const requestFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-drift-request-')), 'request.json');
    writeJson(requestFile, request);
    assert.equal(codexDeliveryHost.readRequestFile(requestFile).graphDir, request.graph_dir);
    fs.rmSync(path.dirname(requestFile), { recursive: true, force: true });
  } finally {
    cleanup(fixture.projectRoot, fixture.linked, fixture.ticketWorktree);
  }
});

test('build drift-check measures a dependent ticket against its merged parent destination', () => {
  const fixture = builderFixture('T-12-13');
  try {
    writeJson(path.join(fixture.graphDir, 'tickets.json'), { tickets: {
      [fixture.id]: ticketRow({ primary_parent: 'T-12-12', pr_base: 'ticket/T-12-12-parent' }) } });
    writeJson(path.join(fixture.graphDir, 'delivery-state.json'), {
      'T-12-12': { status: 'merged', branch: 'ticket/T-12-12-parent', merged_into: 'epic/12-demo' },
      [fixture.id]: { ready: true, status: 'pr-open', pr: 502, branch: ticketRow().branch, base: 'main' },
    });
    const request = deliverDispatch.build(['drift-check', fixture.id, '--runtime', 'claude'], { cwd: fixture.root });
    assert.equal(request.args.tickets[0].baseRef, 'epic/12-demo');
  } finally {
    cleanup(fixture.root);
  }
});

const RETIRED_EPIC = { number: 257, branch: 'epic/12-demo', state: 'MERGED', base: 'main', merge_sha: 'f'.repeat(40) };

function retiredChildFixture(board) {
  const fixture = builderFixture('T-12-13');
  writeJson(path.join(fixture.graphDir, 'tickets.json'), { tickets: {
    [fixture.id]: ticketRow({ primary_parent: 'T-12-12', pr_base: 'ticket/T-12-12-parent', epic: 'epic/12-demo' }) } });
  writeJson(path.join(fixture.graphDir, 'delivery-state.json'), {
    'T-12-12': { status: 'merged', branch: 'ticket/T-12-12-parent', merged_into: 'main' },
    [fixture.id]: { status: 'pending', pr: null, branch: ticketRow().branch, base: 'main', epic: 'epic/12-demo',
      integration_branch: 'main', epic_retired: RETIRED_EPIC, ...board },
  });
  return fixture;
}

test('build drift-check measures a pending child of a parent merged into main against main once the epic is retired', () => {
  const fixture = retiredChildFixture({});
  try {
    const request = deliverDispatch.build(['drift-check', fixture.id, '--runtime', 'claude'], { cwd: fixture.root });
    assert.equal(request.args.tickets[0].baseRef, 'main');
  } finally {
    cleanup(fixture.root);
  }
});

test('build drift-check refuses a parent merged into main without a retired-epic proof', () => {
  for (const board of [{ epic_retired: undefined }, { epic_retired: { ...RETIRED_EPIC, merge_sha: undefined } }, { base: 'epic/12-demo', epic_retired: undefined }]) {
    const fixture = retiredChildFixture(board);
    try {
      assert.throws(() => deliverDispatch.build(['drift-check', fixture.id, '--runtime', 'claude'], { cwd: fixture.root }),
        (error) => error.code === 'BUILD_REFUSED' && error.field === 'base' && /outside a proven retired epic/.test(error.message));
    } finally {
      cleanup(fixture.root);
    }
  }
});

test('an unknown ticket names the --graph-dir remedy for a foreign repository', async () => {
  const fixture = shipyardFixture('T-05-06');
  try {
    await assert.rejects(
      () => deliverDispatch.launch(['--runtime', 'claude', '--ticket', 'T-99-99', '--role', 'executor'], {
        cwd: fixture.root,
        stateDir: sharedStateDir,
      }),
      (error) => error.code === 'UNKNOWN_TICKET' && /--graph-dir <project>\/\.planning\/graph/.test(error.message),
    );
  } finally {
    cleanup(fixture.root);
  }
});

test('an executor launch installs worktree dependencies first and refuses before spawning when that fails', async () => {
  const fixture = shipyardFixture('T-05-07');
  try {
    const order = [];
    const spawn = () => { order.push('spawn'); return { pid: 999999, unref() {}, on() {} }; };
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root, stateDir: sharedStateDir, spawn,
      ensureDependencies(worktree) { order.push(['deps', worktree]); },
    });
    assert.deepEqual(order, [['deps', fs.realpathSync(fixture.root)], 'spawn']);
    const refused = [];
    await assert.rejects(
      () => deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
        cwd: fixture.root, stateDir: sharedStateDir, spawn: () => refused.push('spawn'),
        ensureDependencies() { const error = new Error('worktree-deps: pnpm is not on the host PATH'); error.code = 'DEPENDENCIES_UNAVAILABLE'; throw error; },
      }),
      (error) => error.code === 'DEPENDENCIES_UNAVAILABLE' && /pnpm is not on the host PATH/.test(error.message),
    );
    assert.deepEqual(refused, []);
  } finally {
    cleanup(fixture.root);
  }
});

test('a non-actionable ticket refuses', async () => {
  const fixture = shipyardFixture('T-05-05');
  writeJson(path.join(fixture.graphDir, 'tickets.json'), { tickets: { [fixture.id]: ticketRow() } });
  writeJson(path.join(fixture.graphDir, 'delivery-state.json'), { [fixture.id]: { ready: false } });
  try {
    await assert.rejects(
      () => deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'], {
        cwd: fixture.root,
        stateDir: sharedStateDir,
      }),
      (error) => error.code === 'NOT_ACTIONABLE',
    );
  } finally {
    cleanup(fixture.root);
  }
});

test('a Codex request passes the real validateArgs', async () => {
  const fixture = shipyardFixture('T-06-06');
  try {
    let captured;
    await deliverDispatch.launch(['--runtime', 'codex', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        const argsFile = spawnArgs[spawnArgs.indexOf('--args-file') + 1];
        captured = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(captured.scope.ticket, fixture.id);
    assert.equal(captured.scope.worktree, fs.realpathSync(fixture.root));
    assert.ok(captured.context.prompt.includes(COMMENT_POLICY_SENTENCE));
    const { resolution } = validateArgs({ role: captured.role, signals: captured.signals, context: captured.context });
    assert.equal(resolution.role, 'executor');
  } finally {
    cleanup(fixture.root);
  }
});

let detachedChildRun;
test('the detached child pid is the host process; status/wait report exit and record a dispatch wake', () => {
  detachedChildRun = (async () => {
    await new Promise(resolve => setImmediate(resolve));
    const fixture = shipyardFixture('T-07-07');
    const stub = path.join(fixture.root, 'stub-host.cjs');
    fs.writeFileSync(stub, "console.log(JSON.stringify({pid: process.pid, boundary_store: '/actual/receipts', dispatch_id: 'host-record-7'}));\n");
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-deliver-dispatch-state-'));
    try {
      const launched = await deliverDispatch.launch(
        ['--runtime', 'claude', '--ticket', fixture.id, '--role', 'executor'],
        { cwd: fixture.root, stateDir, claudeHostScript: stub },
      );
      const waited = await deliverDispatch.waitOnce(launched.dispatch_id, { stateDir, intervalMs: 20, timeoutMs: 5000 });
      assert.equal(waited.status, 'exited-ok', JSON.stringify({
        status: waited.status, hostLog: fs.readFileSync(launched.log, 'utf8'),
        result: fs.readFileSync(launched.result, 'utf8'),
      }));
      assert.equal(typeof waited.result.pid, 'number');
      assert.notEqual(waited.result.pid, process.pid);
      assert.equal(typeof launched.boundary_store, 'string');
      assert.equal(waited.boundary_store, '/actual/receipts');
      assert.equal(waited.boundary_dispatch_id, 'host-record-7');
      const status = deliverDispatch.statusOnce(launched.dispatch_id, { stateDir });
      assert.equal(status.status, 'exited-ok');
      assert.equal(status.boundary_store, waited.boundary_store);
      const events = fs.readFileSync(path.join(fixture.graphDir, 'runs', 'wake-events.jsonl'), 'utf8')
        .split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.ok(events.some((event) => event.kind === 'dispatch' && event.run_id === launched.dispatch_id));
    } finally {
      cleanup(fixture.root, stateDir);
    }
  })();
  return detachedChildRun;
});

test('an unknown dispatch id reports lost', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-deliver-dispatch-state-'));
  try {
    const status = deliverDispatch.statusOnce('dd-does-not-exist', { stateDir });
    assert.equal(status.status, 'lost');
  } finally {
    cleanup(stateDir);
  }
});

test('pr-sentinel runs the round preflight first, and a stubbed refusal propagates before any spawn', async () => {
  const fixture = shipyardFixture('T-08-08');
  writeJson(path.join(fixture.graphDir, 'tickets.json'), { tickets: { [fixture.id]: ticketRow() } });
  writeJson(path.join(fixture.graphDir, 'delivery-state.json'), {
    [fixture.id]: { status: 'pr-open', pr: 501, pr_base: 'main', checks: { failing: 1, pending: 0 } },
  });
  try {
    let spawnCalled = false;
    await assert.rejects(
      () => deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'pr-sentinel'], {
        cwd: fixture.root,
        stateDir: sharedStateDir,
        preflightRound() { throw new Error('stubbed preflight refusal'); },
        spawn() { spawnCalled = true; return { pid: 1, unref() {}, on() {} }; },
      }),
      /stubbed preflight refusal/,
    );
    assert.equal(spawnCalled, false);
  } finally {
    cleanup(fixture.root);
  }
});

function epicDispatchFixture(root) {
  const { bindEpic, createRunController } = require('../../plugins/delivery-pipeline/scripts/run-controller.cjs');
  const { createGraphRunStore } = require('../../plugins/delivery-pipeline/scripts/run-store.cjs');
  const { dependencyDigest } = require('../../plugins/delivery-pipeline/scripts/front.cjs');
  const { projectPhaseDependencies } = require('../../plugins/delivery-pipeline/scripts/phase-dependencies.cjs');
  const graphDir = path.join(root, '.planning', 'graph');
  const a = 'T-01-01';
  const b = 'T-02-01';
  const declared = {
    [a]: ticketRow({ phase: '1', epic: 'epic/a', pr_base: 'epic/a', depends_on: [] }),
    [b]: ticketRow({ phase: '2', branch: 'ticket/other', epic: 'epic/b', pr_base: 'epic/b', depends_on: [] }),
  };
  writeJson(path.join(graphDir, 'tickets.json'), { tickets: declared });
  git(root, 'add', '.planning/graph/tickets.json');
  git(root, 'rm', '--cached', '.planning/graph/delivery-state.json');
  git(root, 'commit', '-qm', 'track the canonical graph without runtime state');
  const controller = createRunController({ leaseTtlMs: 120_000 });
  const ownerA = controller.beginEpic(bindEpic({ graphDir, phase: 1 }));
  const ownerB = controller.beginEpic(bindEpic({ graphDir, phase: 2 }));
  const store = createGraphRunStore(graphDir);
  const tickets = projectPhaseDependencies(declared, new Set(Object.values(store.read().epics))).tickets;
  const base = git(root, 'rev-parse', 'HEAD');
  const state = Object.fromEntries([a, b].map((ticket, index) => {
    const row = tickets[ticket];
    return [ticket, {
      status: 'pr-open', matched_by: 'head', branch: row.branch, pr: index + 10, head_sha: base, draft: true,
      base: row.epic, pr_base: row.epic, pr_base_sha: base, merge_state: 'CLEAN',
      checks: { total: 1, passing: 1, failing: 0, pending: 0 },
      dependency_mode: 'independent', dependency_epoch: 0, dependency_digest: dependencyDigest(row),
      pr_binding: { ticket, repo: 'acme/demo', branch: row.branch, number: index + 10 },
    }];
  }));
  publishEpicFixture(root, graphDir, tickets, state, store);
  return { a, b, state, base, graphDir, ownerA, ownerB };
}

function publishEpicFixture(root, graphDir, tickets, state, store, admissionEligibility) {
  const { candidateDigests, policyFingerprint } = require('../../plugins/delivery-pipeline/scripts/epic-admission.cjs');
  const wait = require('../../plugins/delivery-pipeline/scripts/wait-events.cjs');
  const previous = store.readPublicationHead();
  const before = previous ? wait.readPublished({ graphDir }) : null;
  const generation = (before?.metadata.generation || 0) + 1;
  const config = require('../../plugins/delivery-pipeline/scripts/pipeline-config.cjs').loadConfig(root).config;
  const observation = {
    tickets: Object.fromEntries(Object.entries(state).map(([id, row]) =>
      [id, { head: row.head_sha ?? null, pr: row.pr ?? null, status: row.status, base: row.base }])),
    scheduling: { maxConcurrentAgents: config.max_concurrent_agents, admission_policy: policyFingerprint(config) },
  };
  if (admissionEligibility) observation.scheduling.admission_eligibility = admissionEligibility;
  observation.admission = wait.candidateRevisions(before?.observation.admission ?? null, candidateDigests({
    graphDir, tickets, state, observation, ids: Object.keys(tickets),
  }));
  const rendered = JSON.stringify({ actionable: { finalize: ['T-02-01'] }, waiting: {} });
  const stateBody = JSON.stringify(state);
  const generated = new Date().toISOString();
  fs.writeFileSync(path.join(graphDir, 'delivery-state.json'), stateBody);
  fs.writeFileSync(path.join(graphDir, 'delivery-front.json'), rendered);
  writeJson(path.join(graphDir, 'delivery-state-meta.json'), {
    schema_version: 1, generation, observation_generation: generation, generated_at: generated, observed_at: generated,
    generation_identity: crypto.randomUUID(), previous_generation_identity: before?.metadata.generation_identity ?? null,
    observation_projection: observation,
    binding: { schema_version: 1, observation_generation: generation,
      state_digest: wait.digest(stateBody), front_digest: wait.digest(rendered), observation_digest: wait.digest(observation) },
  });
  const published = wait.readPublished({ graphDir });
  assert.equal(published.ok, true, published.reason);
  assert.equal(store.compareAndSetPublicationHead(previous, wait.publicationHead(graphDir)), true);
}

let epicDispatchTests = Promise.resolve();
function epicDispatchTest(name, body) {
  test(name, () => {
    const result = epicDispatchTests.then(body);
    epicDispatchTests = result.catch(() => {});
    return result;
  });
}

epicDispatchTest('epic guard protected preflight uses the scoped front and advances only its exact refs', async () => {
  const f = shipyardFixture();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'step4-origin-'));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: testAuthorityHome });
  try {
    const root = fs.realpathSync(f.root);
    const origin = path.join(folder, 'origin.git');
    git(folder, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'remote', 'add', 'origin', origin);
    const fixture = epicDispatchFixture(root);
    writeJson(path.join(root, '.planning', 'config.json'), {
      git: { base_branch: 'main' }, delivery_pipeline: { gsd_sync: false },
    });
    git(root, 'branch', 'epic/a');
    git(root, 'branch', 'epic/b');
    git(root, 'push', 'origin', 'main', 'epic/a', 'epic/b');
    git(root, 'fetch', 'origin');
    const other = path.join(folder, 'other');
    git(folder, 'clone', '-q', origin, other);
    for (const branch of ['epic/a', 'epic/b']) {
      git(other, 'checkout', '-q', '-B', branch, 'origin/' + branch);
      fs.writeFileSync(path.join(other, 'packed-file'), branch);
      git(other, 'add', 'packed-file');
      git(other, 'commit', '-qm', branch);
      git(other, 'push', 'origin', branch);
    }
    const next = git(other, 'rev-parse', 'epic/a');
    git(other, 'tag', 'remote-only', 'epic/a');
    git(other, 'push', 'origin', 'remote-only');
    git(other, 'checkout', '-qb', 'bundle-only', 'epic/a');
    git(other, 'commit', '--allow-empty', '-qm', 'bundle-only commit');
    const bundleOid = git(other, 'rev-parse', 'HEAD');
    const bundle = path.join(folder, 'only.bundle');
    git(other, 'bundle', 'create', bundle, 'bundle-only');
    const commandBundle = path.join(folder, 'command.bundle');
    fs.copyFileSync(bundle, commandBundle);
    git(root, 'tag', 'local-only');
    git(root, 'update-ref', 'refs/remotes/origin/deleted', fixture.base);
    git(root, 'config', '--add', 'remote.origin.fetch', '+refs/heads/epic/a:refs/remotes/origin/epic/b');
    git(root, 'config', 'fetch.bundleURI', bundle);
    git(root, 'config', 'fetch.writeCommitGraph', 'true');
    git(root, 'config', 'fetch.unpackLimit', '1');
    git(root, 'config', 'fetch.prune', 'true');
    git(root, 'config', 'fetch.pruneTags', 'true');
    git(root, 'config', 'remote.origin.prune', 'true');
    git(root, 'config', 'remote.origin.pruneTags', 'true');
    git(root, 'config', 'remote.origin.tagOpt', '--tags');
    git(root, 'config', 'maintenance.auto', 'true');
    git(root, 'config', 'gc.auto', '1');
    const fetchHead = path.join(root, '.git', 'FETCH_HEAD');
    const trace = path.join(folder, 'git.jsonl');
    fs.writeFileSync(fetchHead, 'unchanged\n');
    const gitRefs = () => git(root, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n');
    const initialRefs = gitRefs();
    const updates = ['refs/heads/epic/a', 'refs/remotes/origin/epic/a'];
    const bin = path.join(folder, 'bin');
    fs.mkdirSync(bin);
    const fetchLocks = path.join(folder, 'fetch-locks');
    fs.writeFileSync(path.join(bin, 'git'), [
      '#!/bin/sh',
      'for arg do',
      '  if [ "$arg" = fetch ]; then',
      '    for lock in "$T5507_STATE_LOCK" "$T5507_TRACKER_LOCK" "$T5507_GIT_LOCK"; do',
      '      if [ -e "$lock" ]; then echo held; else echo absent; fi',
      '    done >> "$T5507_FETCH_LOCKS"',
      '  fi',
      'done',
      'exec "$T5507_TEST_GIT" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const authorityHome = path.join(folder, 'authority-home.cjs');
    fs.writeFileSync(authorityHome, "require('node:os').userInfo = () => ({ homedir: " + JSON.stringify(testAuthorityHome) + " });\n");
    const ghFacts = path.join(folder, 'gh-facts.json');
    writeJson(ghFacts, {
      prs: Object.values(fixture.state).map(row => ({
        number: row.pr, state: 'OPEN', title: row.pr_binding.ticket, url: 'https://example.test/pr/' + row.pr,
        isCrossRepository: false, isDraft: true, headRefName: row.branch, headRefOid: row.head_sha,
        baseRefName: row.base, baseRefOid: git(origin, 'rev-parse', 'refs/heads/' + row.base), mergeStateStatus: 'CLEAN',
      })),
      branches: ['main', 'epic/a', 'epic/b'].map(branch => branch + '\t' + git(origin, 'rev-parse', 'refs/heads/' + branch)).join('\n'),
    });
    fs.writeFileSync(path.join(bin, 'gh'), [
      '#!/usr/bin/env node',
      'const { prs, branches } = require(process.env.T5507_GH_FACTS);',
      'const [command, sub] = process.argv.slice(2);',
      'if (command === "repo") console.log(process.argv.includes("--jq") ? "main" : JSON.stringify({owner:{login:"acme"},name:"demo"}));',
      'else if (command === "pr" && sub === "list") console.log(JSON.stringify(prs));',
      'else if (command === "pr" && sub === "view") console.log(JSON.stringify(prs.find(pr => pr.number === Number(process.argv[4]))));',
      'else if (command === "pr" && sub === "checks") console.log(JSON.stringify([{name:"build",state:"SUCCESS",bucket:"pass"}]));',
      'else if (command === "api" && sub.endsWith("/branches")) console.log(branches);',
      'else if (command === "api" && sub.includes("/compare/")) console.log("0");',
      'else console.log("[]");',
      '',
    ].join('\n'), { mode: 0o755 });
    const env = {
      SHIPYARD_EPIC_BINDING: JSON.stringify(fixture.ownerA.binding),
      SHIPYARD_CAPACITY_STORE: path.join(folder, 'capacity'),
      SHIPYARD_CAPACITY_PROVIDER: 'anthropic', SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'test',
      PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + authorityHome, T5507_GH_FACTS: ghFacts,
      T5507_TEST_GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
      T5507_STATE_LOCK: path.join(fixture.graphDir, '.locks', 'state.lock'),
      T5507_TRACKER_LOCK: path.join(fixture.graphDir, '.locks', 'tracker-record.lock'),
      T5507_GIT_LOCK: path.join(root, '.git', 'shipyard-git.lock'), T5507_FETCH_LOCKS: fetchLocks,
      GIT_TRACE2_EVENT: trace, GIT_TRACE2_CONFIG_PARAMS: 'fetch.bundleURI,fetch.writeCommitGraph,maintenance.auto,gc.auto',
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'fetch.bundleURI', GIT_CONFIG_VALUE_0: commandBundle,
      GIT_CONFIG_KEY_1: 'fetch.writeCommitGraph', GIT_CONFIG_VALUE_1: 'true',
    };
    const args = ['--runtime', 'claude', '--ticket', fixture.a, '--role', 'pr-sentinel', '--graph-dir', fixture.graphDir];
    let spawned = 0;
    const options = { cwd: root, stateDir: sharedStateDir, env,
      observePr(_repo, number) {
        assert.equal(number, 10);
        return { number, state: 'OPEN', headRefName: fixture.state[fixture.a].branch,
          headRefOid: fixture.base, baseRefName: 'epic/a', baseRefOid: next, isCrossRepository: false };
      },
      preflightRun(_file, argv, input) {
        assert.deepEqual(argv.slice(1), ['--graph', fixture.graphDir]);
        assert.match(input.env.GIT_CONFIG_PARAMETERS, /fetch.writeCommitGraph=false/);
        assert.equal(fs.existsSync(path.join(root, '.git', 'shipyard-git.lock')), false);
        const sync = spawnSync(_file, argv, { ...input, encoding: 'utf8' });
        assert.equal(sync.status, 0, sync.stderr + sync.stdout);
      },
      spawn(_file, _argv, input) {
        spawned++;
        assert.match(input.env.SHIPYARD_EPIC_ATTEMPT, /^guard-/);
        assert.equal(input.env.SHIPYARD_EPIC_BINDING, undefined);
        return { pid: 999999, unref() {}, on() {} };
      } };
    const admission = require('../../plugins/delivery-pipeline/scripts/epic-admission.cjs');
    let dutySummary = '';
    await deliverDispatch.main(['guard-admit', fixture.a, '--action', 'finalize', '--graph-dir', fixture.graphDir],
      { write(value) { dutySummary += value; } }, options);
    const duty = { ...JSON.parse(dutySummary), graphDir: fixture.graphDir };
    assert.equal(admission.verifyDuty(duty, options).pr, 10);
    assert.equal(admission.reconcileAttempt(duty, { ...options, observeReceipt: () => ({
      attempt: duty.duty, quiescent: true, disposition: 'not_applied', receipt_digest: 'e'.repeat(64),
    }) }).status, 'settled');
    assert.equal(fs.existsSync(env.SHIPYARD_CAPACITY_STORE), false);
    const { createGraphRunStore, epicKey, intentKey } = require('../../plugins/delivery-pipeline/scripts/run-store.cjs');
    const binding = fixture.ownerA.binding;
    const checkpoint = () => createGraphRunStore(fixture.graphDir).read().epics[epicKey(binding)].checkpoint;
    let refused;
    await assert.rejects(() => deliverDispatch.launch(args, { ...options, preflightRound({ guard }) {
      refused = guard;
      throw new Error('preflight refused before beginning Git work');
    } }), /preflight refused before beginning Git work/);
    assert.equal(checkpoint().recovery.admission.attempts[refused].status, 'settled');
    assert.equal(checkpoint().intents[intentKey(binding, refused)].settlement.disposition, 'not_applied');
    assert.equal(spawned, 0);

    let interrupted;
    await assert.rejects(() => deliverDispatch.launch(args, { ...options, preflightRound({ guard }) {
      const request = { graphDir: fixture.graphDir, guard, ticket: fixture.a, worktree: root, base: 'epic/a' };
      interrupted = { ...request, effect: admission.reserveGuardRef(request, options) };
      throw new Error('preflight lost its Git outcome');
    } }), /preflight lost its Git outcome/);
    assert.equal(checkpoint().recovery.admission.attempts[interrupted.guard].status, 'registered');
    assert.equal(checkpoint().intents[intentKey(binding, interrupted.effect)].status, 'linked');
    await assert.rejects(() => deliverDispatch.launch(args, options), { code: 'RECONCILE_REQUIRED' });
    admission.settleGuardRef({ ...interrupted, disposition: 'not_applied' }, options);
    await deliverDispatch.main(['guard-reconcile', '--guard', interrupted.guard, '--graph-dir', fixture.graphDir],
      { write() {} }, options);
    git(origin, 'update-ref', '-d', 'refs/heads/epic/a', next);
    let unresolved;
    await assert.rejects(() => deliverDispatch.launch(args, options), error => {
      unresolved = /guard-reconcile --guard '(guard-[a-f0-9-]+)'/.exec(error.message)?.[1];
      return error.code === 'BASE_FETCH_FAILED' && unresolved && error.message.includes('--role pr-sentinel')
        && !error.message.includes('git fetch');
    });
    assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/epic/a'), fixture.base);
    assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/epic/b'), fixture.base);
    assert.deepEqual(gitRefs(), initialRefs);
    assert.equal(spawned, 0);
    assert.equal(checkpoint().recovery.admission.attempts[unresolved].status, 'settled');
    git(origin, 'update-ref', 'refs/heads/epic/a', next);
    const result = await deliverDispatch.launch(args, options);
    assert.match(result.attempt, /^guard-/);
    assert.equal(spawned, 1);
    assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/epic/a'), next);
    assert.equal(git(root, 'rev-parse', 'refs/heads/epic/a'), next);
    assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/epic/b'), fixture.base);
    assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/deleted'), fixture.base);
    assert.equal(git(root, 'tag', '--list'), 'local-only');
    assert.equal(git(root, 'for-each-ref', '--format=%(refname)', 'refs/bundle', 'refs/heads/bundle-only'), '');
    assert.throws(() => git(root, 'cat-file', '-e', bundleOid));
    const unmodifiedRefs = refs => refs.filter(ref => !updates.some(update => ref.startsWith(update + ' ')));
    assert.deepEqual(unmodifiedRefs(gitRefs()), unmodifiedRefs(initialRefs));
    assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'unchanged\n');
    assert.equal(fs.existsSync(path.join(root, '.git', 'objects', 'info', 'commit-graph')), false);
    const preflight = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/sentinel-preflight.cjs');
    const direct = (target, selector, extraEnv) => spawnSync(process.execPath, [
      preflight, '--worktree', root, '--base', target, '--graph-dir', fixture.graphDir,
      ...(selector ? ['--guard', selector] : []), '--json',
    ], { cwd: root, env: { ...process.env, ...env, ...extraEnv }, encoding: 'utf8' });
    git(root, 'update-ref', 'refs/heads/epic/a', fixture.base, next);
    git(root, 'update-ref', 'refs/remotes/origin/epic/a', fixture.base, next);
    assert.deepEqual(gitRefs(), initialRefs);
    assert.equal(direct('epic/a', null, { SHIPYARD_EPIC_BINDING: '' }).status, 1);
    assert.equal(direct('epic/a', 'guard-00000000-0000-0000-0000-000000000000').status, 1);
    assert.equal(direct('epic/b', result.attempt).status, 1);
    assert.equal(direct('epic/a', result.attempt, { SHIPYARD_EPIC_BINDING: JSON.stringify(fixture.ownerB.binding) }).status, 1);
    assert.equal(direct('epic/a', result.attempt, { SHIPYARD_EPIC_BINDING: JSON.stringify({
      ...fixture.ownerA.binding, epoch: fixture.ownerA.binding.epoch + 1,
    }) }).status, 1);
    assert.deepEqual(gitRefs(), initialRefs);
    git(root, 'commit-graph', 'write', '--reachable', '--split');
    const graphs = path.join(root, '.git', 'objects', 'info', 'commit-graphs');
    const graphFiles = () => fs.readdirSync(graphs).sort().map(file => [file, fs.readFileSync(path.join(graphs, file))]);
    const originalGraphs = graphFiles();
    const directResult = direct('epic/a', result.attempt);
    assert.equal(directResult.status, 0, directResult.stderr + directResult.stdout);
    assert.equal(JSON.parse(directResult.stdout).base_oid, next);
    assert.equal(git(root, 'rev-parse', 'refs/heads/epic/a'), next);
    assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/epic/a'), next);
    assert.deepEqual(unmodifiedRefs(gitRefs()), unmodifiedRefs(initialRefs));
    assert.deepEqual(graphFiles(), originalGraphs);
    assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'unchanged\n');
    assert.equal(fs.readFileSync(fetchLocks, 'utf8'), 'absent\nabsent\nheld\n'.repeat(3));
    const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const fetches = events.filter(event => event.event === 'start' && event.argv.includes('fetch'));
    assert.equal(fetches.length, 3);
    const { intents } = checkpoint();
    const scratchRefs = new Set();
    for (const [index, { argv, sid }] of fetches.entries()) {
      const [remote, refspec] = argv.slice(-2);
      assert.equal(remote, 'origin');
      const destination = /^refs\/heads\/epic\/a:(refs\/shipyard\/preflight\/(duty-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))$/.exec(refspec);
      assert.ok(destination, refspec);
      const [, scratchRef, dutyId] = destination;
      assert.ok(!scratchRefs.has(scratchRef), scratchRef);
      scratchRefs.add(scratchRef);
      const intent = intents[intentKey(binding, dutyId)];
      assert.equal(intent?.operation.action, 'preflight');
      assert.equal(intent.operation.details.parent, index === 0 ? unresolved : result.attempt);
      assert.equal(intent.operation.branch, 'refs/heads/epic/a');
      assert.equal(intent.operation.base, next);
      assert.equal(intent.settlement?.disposition, index === 0 ? 'not_applied' : 'applied');
      for (const flag of ['--refmap=', '--no-tags', '--no-prune', '--no-prune-tags', '--no-write-fetch-head',
        '--no-recurse-submodules', '--no-auto-maintenance', 'fetch.bundleURI=', 'fetch.writeCommitGraph=false']) {
        assert.ok(argv.includes(flag), flag);
      }
      const settings = new Map(events.filter(event => event.event === 'def_param' && event.sid === sid)
        .map(event => [event.param, event.value]));
      assert.deepEqual(Object.fromEntries(settings), {
        'fetch.bundleuri': '', 'fetch.writecommitgraph': 'false', 'maintenance.auto': 'false', 'gc.auto': '0',
      });
    }
    assert.equal(git(root, 'for-each-ref', '--format=%(refname)', 'refs/shipyard/preflight'), '');
    assert.ok(!events.some(event => ['maintenance', 'gc', 'bundle', 'commit-graph'].includes(event.name)));
    await assert.rejects(() => deliverDispatch.launch(args, options), { code: 'RECONCILE_REQUIRED' });
    await assert.rejects(() => deliverDispatch.launch(args.map(arg => arg === 'claude' ? 'codex' : arg), {
      ...options, env: { ...env, SHIPYARD_CAPACITY_PROVIDER: 'openai' },
    }), { code: 'RECONCILE_REQUIRED' });
    await assert.rejects(() => deliverDispatch.launch(args, { ...options, env: {
      ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(fixture.ownerB.binding),
    } }), { code: 'EPIC_MEMBERSHIP_MISMATCH' });
    assert.equal(spawned, 1);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(f.root, folder);
  }
});

epicDispatchTest('epic claim executor launch requires a prepared attempt before running dependency setup', async () => {
  const f = shipyardFixture();
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: testAuthorityHome });
  try {
    git(f.root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
    const fixture = epicDispatchFixture(fs.realpathSync(f.root));
    const args = ['--runtime', 'codex', '--ticket', fixture.a, '--role', 'executor', '--graph-dir', fixture.graphDir];
    const options = { cwd: f.root, env: { SHIPYARD_EPIC_BINDING: JSON.stringify(fixture.ownerA.binding) },
      ensureDependencies() { assert.fail('dependency setup ran without a claim'); },
      spawn() { assert.fail('native host spawned without a claim'); } };
    await assert.rejects(() => deliverDispatch.launch(args, options), { code: 'CLAIM_REQUIRED' });
    await assert.rejects(() => deliverDispatch.launch([...args, '--claim', 'successor-forged'], options), { code: 'ATTEMPT_UNKNOWN' });
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(f.root);
  }
});

for (const landed of [false, true]) {
  epicDispatchTest(`epic prepare binds a foreign diamond using ${landed ? 'the verified open carrier' : 'the renamed parents'}`, async () => {
    const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
    const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'epic-prepare-')));
    const planning = initRepo(path.join(area, 'planning'));
    const checkout = initRepo(path.join(area, 'checkout'));
    const origin = path.join(area, 'bare.git');
    const worktrees = path.join(area, 'tickets');
    const originalUserInfo = os.userInfo;
    os.userInfo = () => ({ homedir: area });
    try {
      git(area, 'init', '--bare', '-q', 'bare.git');
      fs.writeFileSync(path.join(checkout, 'src.js'), 'base\n');
      commitAll(checkout, 'base');
      const base = git(checkout, 'rev-parse', 'HEAD');
      const epic = 'epic/phase';
      const renamed = 'ticket/changed';
      const carrierCanonical = 'ticket/carrier';
      const carrier = landed ? carrierCanonical : 'ticket/changed-carrier';
      git(checkout, 'branch', epic);
      git(checkout, 'checkout', '-qb', renamed);
      fs.writeFileSync(path.join(checkout, 'src.js'), 'landed or renamed parent\n');
      commitAll(checkout, 'parent work');
      const pinned = git(checkout, 'rev-parse', 'HEAD');
      if (landed) git(checkout, 'branch', carrier, pinned);
      else {
        git(checkout, 'checkout', '-qb', carrier, base);
        fs.writeFileSync(path.join(checkout, 'carrier.txt'), 'non-primary parent\n');
        commitAll(checkout, 'carrier work');
      }
      const carrierHead = git(checkout, 'rev-parse', carrier);
      git(checkout, 'checkout', '-q', 'main');
      git(checkout, 'remote', 'add', 'origin', origin);
      git(checkout, 'push', '-q', 'origin', 'main', epic, renamed, carrier);
      git(checkout, 'remote', 'set-url', 'origin', 'git@github.com:acme/foreign.git');
      const graphDir = path.join(planning, '.planning', 'graph');
      const plan = '.planning/phase.md';
      const parent = 'T-01-01', other = 'T-01-02', child = 'T-01-03';
      const row = (branch, prBase, dependsOn = [], primary = null) =>
        ticketRow({ branch, epic, plan, repo: 'acme/foreign', phase: '1', pr_base: prBase,
          depends_on: dependsOn, primary_parent: primary, files: ['src.js'] });
      const declared = {
        [parent]: row('ticket/parent', epic), [other]: row(carrierCanonical, epic),
        [child]: { ...row('ticket/child', 'ticket/parent', [parent, other], parent), jira: 'DEMO-3' },
      };
      writeJson(path.join(graphDir, 'tickets.json'), { tickets: declared });
      writeJson(path.join(planning, '.planning', 'config.json'), { pipeline: { jira_todo_statuses: 'To Do' } });
      fs.writeFileSync(path.join(planning, plan), PLAN_TEXT);
      commitAll(planning, 'planning graph');
      if (!landed) writeJson(path.join(checkout, '.planning', 'graph', 'tickets.json'), {
        tickets: { [child]: { ...declared[child], branch: 'ticket/unrelated' } },
      });
      const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
      const { createGraphRunStore, digest } = require(path.join(scripts, 'run-store.cjs'));
      const { dependencyDigest } = require(path.join(scripts, 'front.cjs'));
      const { projectPhaseDependencies } = require(path.join(scripts, 'phase-dependencies.cjs'));
      const controller = createRunController({ leaseTtlMs: 120_000 });
      const owner = controller.beginEpic(bindEpic({ graphDir, phase: 1 }));
      const verified = landed && controller.updateEpic(owner.binding, checkpoint => {
        checkpoint.handoff[parent] = {
          status: 'verified', outcome: 'external', repository: 'acme/foreign', epic, intentId: 'original-merge',
          parent: { ticket: parent, number: 30, branch: renamed, headOid: pinned },
          landingOid: pinned, target: carrier, targetOid: pinned, targetRef: 'refs/remotes/origin/' + carrier,
          children: { [child]: { status: 'absent' } }, childBases: { [child]: carrier },
        };
      });
      const store = createGraphRunStore(graphDir);
      const tickets = projectPhaseDependencies(declared, new Set(Object.values(store.read().epics))).tickets;
      const state = Object.fromEntries(Object.entries(tickets).map(([id, ticket]) => [id, {
        branch: ticket.branch, repo: ticket.repo, dependency_epoch: 0, dependency_mode: 'independent',
        dependency_digest: dependencyDigest(ticket), repo_resolution: { executable: true, repository_root: checkout },
      }]));
      const open = (id, number, branch, oid, prBase) => ({
        ...state[id], status: 'pr-open', matched_by: branch === tickets[id].branch ? 'head' : 'recorded',
        pr: number, head_sha: oid, base: prBase, pr_base: prBase, pr_base_sha: base, pr_branch: branch,
        pr_binding: { number, branch, ticket: id, repo: 'acme/foreign' }, draft: true,
        checks: { total: 1, pending: 0, failing: 0 },
      });
      state[parent] = open(parent, 30, renamed, pinned, landed ? carrier : epic);
      if (landed) Object.assign(state[parent], { status: 'merged', merged_into: carrier, merge_sha: pinned });
      state[other] = open(other, 31, carrier, carrierHead, epic);
      const selected = landed ? carrier : renamed;
      Object.assign(state[child], { status: 'pending', ready: true, base: selected, base_oid: pinned,
        cascade_merge: [carrier], epic });
      const admissionEligibility = verified
        ? { [child]: { parked: false, handoff: digest(verified.checkpoint.handoff[parent]) } }
        : undefined;
      publishEpicFixture(planning, graphDir, tickets, state, store, admissionEligibility);
      const { transitionGitGuard } = require(path.join(scripts, 'lock.cjs'));
      assert.equal(transitionGitGuard(checkout, facts =>
        ({ ...facts, intakeClosed: true, inventoryComplete: true, processes: [] })).mode, 'active');
      const preload = path.join(area, 'test-authority.cjs');
      const ssh = path.join(area, 'offline-ssh');
      fs.writeFileSync(preload, `require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(area)} });\n`);
      fs.writeFileSync(ssh, '#!/bin/sh\nexec git upload-pack "$T5507_TEST_ORIGIN"\n', { mode: 0o755 });
      const env = {
        NODE_OPTIONS: '--require=' + preload, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'ssh', T5507_TEST_ORIGIN: origin,
        SHIPYARD_EPIC_BINDING: JSON.stringify(owner.binding), SHIPYARD_WORKTREE_ROOT: worktrees,
        SHIPYARD_CAPACITY_STORE: path.join(area, 'capacity'), SHIPYARD_CAPACITY_PROVIDER: 'openai',
        SHIPYARD_CAPACITY_ACCOUNT_SCOPE: 'test',
      };
      const options = { cwd: checkout, env,
        observePr(_repo, number) {
          const subject = number === 30 ? state[parent] : state[other];
          return { number, state: 'OPEN', headRefName: subject.pr_branch, headRefOid: subject.head_sha,
            baseRefName: subject.pr_base, baseRefOid: subject.pr_base_sha, isCrossRepository: false };
        } };
      const command = async (...argv) => {
        let output = '';
        await deliverDispatch.main(argv, { write(value) { output += value; } }, options);
        return JSON.parse(output);
      };
      const flags = ['--graph-dir', graphDir];
      const claim = await command('tracker-challenge', child, '--stage', 'claim', ...flags);
      const claimFlags = ['--claim', claim.claim, ...flags];
      const record = (challenge, assignee) => command('record-tracker', child, ...claimFlags,
        '--challenge', challenge, '--status', 'To Do', '--assignee', assignee);
      assert.equal((await record(claim.challenge, 'none')).eligible, true);
      if (!landed) {
        git(origin, 'update-ref', 'refs/heads/' + carrier, base, carrierHead);
        await assert.rejects(() => command('prepare', child, '--runtime', 'codex', ...claimFlags), { code: 'BASE_MOVED' });
        assert.equal(fs.existsSync(path.join(worktrees, child)), false);
        git(origin, 'update-ref', 'refs/heads/' + carrier, carrierHead, base);
      }
      const prepared = await command('prepare', child, '--runtime', 'codex', ...claimFlags);
      assert.equal(prepared.graph_dir, graphDir);
      assert.equal(prepared.base.base, selected);
      assert.equal(prepared.base.oid, pinned);
      assert.equal(prepared.base.proof.kind, landed ? 'stack-landing' : 'open-parent');
      assert.equal(prepared.base.inherited[carrier], carrierHead);
      git(prepared.worktree, 'merge-base', '--is-ancestor', pinned, 'HEAD');
      git(prepared.worktree, 'merge-base', '--is-ancestor', carrierHead, 'HEAD');
      if (!landed) assert.equal(fs.readFileSync(path.join(prepared.worktree, 'carrier.txt'), 'utf8'), 'non-primary parent\n');
      assert.equal(git(prepared.worktree, 'branch', '--show-current'), 'ticket/child');
      const setup = await command('tracker-challenge', child, '--stage', 'setup', ...claimFlags);
      const launch = ['--runtime', 'codex', '--ticket', child, '--role', 'executor', ...claimFlags];
      let spawned = 0;
      const launchOptions = { ...options, cwd: prepared.worktree, stateDir: path.join(area, 'dispatch'),
        spawn(_file, _args, launchInput) {
          spawned++;
          assert.equal(launchInput.env.SHIPYARD_EPIC_ATTEMPT, claim.claim);
          assert.equal(launchInput.env.SHIPYARD_EPIC_BINDING, undefined);
          assert.equal(launchInput.env.SHIPYARD_GRAPH_DIR, graphDir);
          return { pid: process.pid, unref() {}, on() {} };
        } };
      if (!landed) {
        assert.equal((await record(setup.challenge, 'assigned')).eligible, false);
        await assert.rejects(() => command('confirm-setup', child, ...claimFlags), { code: 'TRACKER_REQUIRED' });
        await assert.rejects(() => deliverDispatch.launch(launch, launchOptions), { code: 'TRACKER_REQUIRED' });
        assert.equal(spawned, 0);
        fs.appendFileSync(path.join(prepared.worktree, 'src.js'), 'child only\n');
        commitAll(prepared.worktree, 'child work');
        const advanced = git(checkout, 'commit-tree', git(checkout, 'rev-parse', carrier + '^{tree}'),
          '-p', carrierHead, '-m', 'advance the renamed carrier');
        git(checkout, 'push', '-q', origin, `${advanced}:refs/heads/${carrier}`);
        git(checkout, 'fetch', '-q', origin, `refs/heads/${carrier}:refs/remotes/origin/${carrier}`);
        state[other].head_sha = advanced;
        publishEpicFixture(planning, graphDir, tickets, state, store);
        const args = [path.join(scripts, 'scope-gate.cjs'), child, '--worktree', prepared.worktree, '--base', pinned, '--graph', graphDir, '--json'];
        const gate = (...extra) => spawnSync(process.execPath, [...args, ...extra], {
          cwd: prepared.worktree, encoding: 'utf8', env: { ...process.env, ...env },
        });
        const newerBoard = gate();
        assert.equal(newerBoard.status, 2, newerBoard.stderr + newerBoard.stdout);
        assert.match(newerBoard.stderr, /worktree does not contain the committed carrier head/);
        const originalScope = gate('--claim', claim.claim);
        assert.equal(originalScope.status, 0, originalScope.stderr + originalScope.stdout);
        assert.deepEqual(JSON.parse(originalScope.stdout).outside, []);
        const wrongClaim = gate('--claim', 'successor-' + crypto.randomUUID());
        assert.equal(wrongClaim.status, 2, wrongClaim.stderr + wrongClaim.stdout);
        assert.match(wrongClaim.stderr, /durable successor dispatch/);
      } else {
        assert.equal((await record(setup.challenge, 'none')).eligible, true);
        assert.equal((await command('confirm-setup', child, ...claimFlags)).status, 'prepared');
        await assert.rejects(() => deliverDispatch.launch(launch, launchOptions), { code: 'TRACKER_REQUIRED' });
        const native = await command('tracker-challenge', child, '--stage', 'native', ...claimFlags);
        await assert.rejects(() => record(setup.challenge, 'none'), { code: 'TRACKER_STALE' });
        assert.equal((await record(native.challenge, 'none')).eligible, true);
        git(origin, 'update-ref', 'refs/heads/' + carrier, base, pinned);
        await assert.rejects(() => deliverDispatch.launch(launch, launchOptions), { code: 'BASE_MOVED' });
        git(origin, 'update-ref', 'refs/heads/' + carrier, pinned, base);
        assert.equal(spawned, 0);
        const result = await deliverDispatch.launch(launch, launchOptions);
        assert.equal(result.attempt, claim.claim);
        const { consumeNative } = require(path.join(scripts, 'epic-admission.cjs'));
        const input = { graphDir, claim: claim.claim, ticket: child, runtime: 'codex', worktree: prepared.worktree };
        const nativeOptions = { ...options, env: { ...env, SHIPYARD_EPIC_ATTEMPT: claim.claim, SHIPYARD_EPIC_BINDING: '' } };
        assert.equal(consumeNative(input, nativeOptions).status, 'native');
        assert.throws(() => consumeNative(input, nativeOptions), { code: 'TRACKER_REQUIRED' });
        await assert.rejects(() => command('claim-reconcile', ...claimFlags), { code: 'RECONCILE_REQUIRED' });
        assert.equal(spawned, 1);
      }
    } finally {
      os.userInfo = originalUserInfo;
      cleanup(area);
    }
  });
}

test('a target-project fixture gets NEUTRAL guides; a fixture with a committed shipyard manifest gets neither', async () => {
  const target = targetProjectFixture('T-09-09');
  const shipyard = shipyardFixture('T-10-10');
  try {
    let targetCaptured;
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', target.id, '--role', 'executor', '--graph-dir', target.graphDir], {
      cwd: target.ticketWorktree,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        const requestFile = spawnArgs[spawnArgs.indexOf('--request-file') + 1];
        targetCaptured = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(targetCaptured.args.prBodyGuide, prHygiene.NEUTRAL_PR_BODY_GUIDE);
    assert.equal(targetCaptured.args.deliveryRulesHint, prHygiene.NEUTRAL_DELIVERY_RULES_HINT);
    validateRequest('executors', targetCaptured);

    let shipyardCaptured;
    await deliverDispatch.launch(['--runtime', 'claude', '--ticket', shipyard.id, '--role', 'executor'], {
      cwd: shipyard.root,
      stateDir: sharedStateDir,
      spawn(command, spawnArgs) {
        const requestFile = spawnArgs[spawnArgs.indexOf('--request-file') + 1];
        shipyardCaptured = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
        return { pid: 999999, unref() {}, on() {} };
      },
    });
    assert.equal(Object.prototype.hasOwnProperty.call(shipyardCaptured.args, 'prBodyGuide'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(shipyardCaptured.args, 'deliveryRulesHint'), false);
    validateRequest('executors', shipyardCaptured);
  } finally {
    cleanup(target.projectRoot, target.ticketWorktree, shipyard.root);
  }
});

function brokenBundle(runtimeRoot) {
  const bundle = path.join(runtimeRoot, 'shipyard');
  fs.mkdirSync(path.join(bundle, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'codex-capabilities.json'), '{}');
  return path.join(bundle, 'scripts');
}

function noSpawn() {
  return () => { throw new Error('spawn must not be called'); };
}

function dispatchDirs(stateDir) {
  try { return fs.readdirSync(stateDir).filter((name) => name.startsWith('dd-')); } catch { return []; }
}

test('launch isolates os.homedir from the real authority namespace', () => {
  assert.equal(os.homedir(), testAuthorityHome);
});

test('launch refuses a broken installed bundle before creating a dispatch directory or spawning', async () => {
  const fixture = shipyardFixture('T-50-61');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-refuse-'));
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-bundle-'));
  const stderr = [];
  try {
    await assert.rejects(deliverDispatch.launch(['--runtime', 'codex', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root, stateDir, hostScriptDir: brokenBundle(runtimeRoot), spawn: noSpawn(),
      preflightStderr: { write(text) { stderr.push(text); } },
    }), (error) => error.code === 'PREFLIGHT_REFUSED');
    assert.match(stderr.join(''), /hint\[BUNDLE_MANIFEST_INVALID\]/);
    assert.deepEqual(dispatchDirs(stateDir), []);
  } finally {
    cleanup(fixture.root, stateDir, runtimeRoot);
  }
});

test('launch preserves runtime variables and clears inherited epic credentials', async () => {
  const fixture = shipyardFixture('T-50-62');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-env-'));
  try {
    let seen;
    await deliverDispatch.launch(['--runtime', 'codex', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root, stateDir, env: {
        SHIPYARD_TEST_PRESERVED: 'kept', SHIPYARD_EPIC_BINDING: 'coordinator-only', SHIPYARD_EPIC_ATTEMPT: 'prior-attempt',
      },
      spawn(_command, _args, spawnOptions) { seen = spawnOptions.env; return { pid: 999999, unref() {}, on() {} }; },
    });
    assert.equal(seen.SHIPYARD_TEST_PRESERVED, 'kept');
    assert.equal(seen.SHIPYARD_EPIC_BINDING, undefined);
    assert.equal(seen.SHIPYARD_EPIC_ATTEMPT, undefined);
    assert.equal(seen.SHIPYARD_GRAPH_DIR, fs.realpathSync(fixture.graphDir));
    assert.equal(seen.HOME, process.env.HOME);
  } finally {
    cleanup(fixture.root, stateDir);
  }
});

const authorityLstatSync = fs.lstatSync;
let unreadableAuthorityRun;
test('an unreadable authority namespace does not stop a healthy launch but other findings still refuse', () => {
  unreadableAuthorityRun = (async () => {
    const fixture = shipyardFixture('T-50-63');
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-eperm-'));
    const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-bundle-'));
    const original = fs.lstatSync;
    const injected = mock.method(fs, 'lstatSync', function (target, ...rest) {
      if (String(target).includes('role-artifact-authority')) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      return original.call(this, target, ...rest);
    });
    const stderr = [];
    const sink = { write(text) { stderr.push(text); } };
    try {
      let spawned = 0;
      await deliverDispatch.launch(['--runtime', 'codex', '--ticket', fixture.id, '--role', 'executor'], {
        cwd: fixture.root, stateDir, preflightStderr: sink,
        spawn() { spawned += 1; return { pid: 999999, unref() {}, on() {} }; },
      });
      assert.equal(spawned, 1);
      assert.equal(/hint\[/.test(stderr.join('')), false);
      const before = dispatchDirs(stateDir).length;
      await assert.rejects(deliverDispatch.launch(['--runtime', 'codex', '--ticket', fixture.id, '--role', 'executor'], {
        cwd: fixture.root, stateDir, hostScriptDir: brokenBundle(runtimeRoot), spawn: noSpawn(), preflightStderr: sink,
      }), (error) => error.code === 'PREFLIGHT_REFUSED');
      assert.equal(dispatchDirs(stateDir).length, before);
    } finally {
      injected.mock.restore();
      cleanup(fixture.root, stateDir, runtimeRoot);
    }
  })();
  return unreadableAuthorityRun;
});

test('a refused launch names the runtime delivery host in its remedy, never deliver-dispatch', async () => {
  const fixture = shipyardFixture('T-50-64');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-host-name-'));
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-host-bundle-'));
  const stderr = [];
  try {
    await assert.rejects(deliverDispatch.launch(['--runtime', 'codex', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root, stateDir, hostScriptDir: brokenBundle(runtimeRoot), spawn: noSpawn(),
      preflightStderr: { write(text) { stderr.push(text); } },
    }), (error) => error.code === 'PREFLIGHT_REFUSED');
    const text = stderr.join('');
    assert.match(text, /codex-delivery-host\.cjs --preflight/);
    assert.equal(text.includes('deliver-dispatch.cjs'), false);
  } finally {
    cleanup(fixture.root, stateDir, runtimeRoot);
  }
});

test('decomposition build carries repositoryIdentity for a path with a space and an origin remote', () => {
  const fixture = planningBuilderFixture('INV-50-20', 'shipyard deliver dispatch id-');
  try {
    git(fixture.root, 'remote', 'add', 'origin', 'https://github.com/Example/Repo.git');
    const identity = fs.realpathSync(path.join(fixture.root, '.git'));
    const request = deliverDispatch.build(['decomposition', fixture.invId, '--phase', '44', '--runtime', 'codex'],
      { cwd: fixture.root, graphDir: fixture.graphDir });
    assert.equal(request.scope.repository, identity);
    assert.ok(request.subject.endsWith(`;repository=${identity}`));
    assert.equal(request.scope.ticket, request.subject);
    assert.equal(request.subject.includes('example/repo'), false);
  } finally {
    cleanup(fixture.root);
  }
});

test('decomposition build carries the zero-padded phase CONTEXT and RESEARCH for a single-digit phase', () => {
  const fixture = planningBuilderFixture('INV-50-21', 'deliver-dispatch-padded-');
  try {
    const phaseDir = path.join(fixture.root, '.planning', 'phases', '01-demo');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-CONTEXT.md'), '# Context\n');
    fs.writeFileSync(path.join(phaseDir, '01-RESEARCH.md'), '# Research\n');
    for (const runtime of ['claude', 'codex']) {
      const request = deliverDispatch.build(['decomposition', fixture.invId, '--phase', '1', '--runtime', runtime],
        { cwd: fixture.root, graphDir: fixture.graphDir });
      const serialized = JSON.stringify(request);
      assert.ok(serialized.includes('.planning/phases/01-demo/01-RESEARCH.md'), `${runtime} keeps the padded research ref`);
      assert.ok(serialized.includes('.planning/phases/01-demo/01-CONTEXT.md'), `${runtime} keeps the padded context ref`);
    }
    fs.writeFileSync(path.join(phaseDir, '1-RESEARCH.md'), '# Research again\n');
    assert.throws(() => deliverDispatch.build(['decomposition', fixture.invId, '--phase', '1', '--runtime', 'claude'],
      { cwd: fixture.root, graphDir: fixture.graphDir }), (error) => error.code === 'BUILD_REFUSED' && /ambiguous/.test(error.message));
  } finally {
    cleanup(fixture.root);
  }
});

test('preflight reads the launch graph directory project, not the worktree project', async () => {
  const fixture = shipyardFixture('T-50-64');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliver-dispatch-graph-'));
  try {
    let graphSeen;
    await deliverDispatch.launch(['--runtime', 'codex', '--ticket', fixture.id, '--role', 'executor'], {
      cwd: fixture.root, stateDir,
      spawn(_command, _args, spawnOptions) { graphSeen = spawnOptions.env.SHIPYARD_GRAPH_DIR; return { pid: 999999, unref() {}, on() {} }; },
    });
    assert.equal(graphSeen, fs.realpathSync(fixture.graphDir));
  } finally {
    cleanup(fixture.root, stateDir);
  }
});

for (const jira of [null, 'PRJ-42']) test(`phase code-review builders use graph epic identity (${jira})`, () => {
  const f = shipyardFixture();
  try {
    const branch = jira ? 'feat/PRJ-42-demo' : 'epic/01-demo';
    git(f.root, 'checkout', '-q', '-b', branch);
    const graph = { epics: { 1: { branch, phaseDir: '01-demo', repos: [null], jira } },
      tickets: { [f.id]: { ...ticketRow(), epic: branch, phaseDir: '01-demo', repo: null } } };
    writeJson(path.join(f.graphDir, 'tickets.json'), graph);
    writeJson(path.join(f.root, '.planning/config.json'), { git: { base_branch: 'main' }, delivery_pipeline: { code_review: 'hold' } });
    const live = { number: 801, state: 'OPEN', headRefName: branch, headRefOid: git(f.root, 'rev-parse', 'HEAD'),
      baseRefName: 'main', baseRefOid: git(f.root, 'rev-parse', 'HEAD') };
    const options = { cwd: f.root, graphDir: f.graphDir, getPullRequest: () => live };
    const args = ['code-review', '01-demo', '--phase', '1', '--pr', '801'];
    for (const runtime of ['claude', 'codex']) {
      const request = deliverDispatch.build([...args, '--runtime', runtime], options);
      assert.strictEqual(request.role, 'code-review');
      if (runtime === 'claude') assert.strictEqual(parseRequest(request).role, 'code-review');
      else {
        const { scope, graph_dir, ...launch } = request;
        assert.strictEqual(validateArgs(launch).request.role, 'code-review');
        assert.strictEqual(require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs')
          .parseSubject('architecture-review', scope.ticket).repository,
        require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs').repositoryIdentity(f.root));
      }
    }
    for (const argv of [args.slice(0, 2), args.slice(0, 4), [args[0], args[1], '--pr', '801'],
      [...args, '--unknown', 'x'], [args[0], args[1], '--repo', 'owner/repo']])
      assert.throws(() => deliverDispatch.build(argv, options), /requires|unsupported/);
    for (const patch of [{ baseRefName: 'other' }, { headRefOid: 'a'.repeat(40) }]) {
      assert.throws(() => deliverDispatch.build(args, { ...options, getPullRequest: () => ({ ...live, ...patch }) }));
    }
    for (const unknown of ['unknown', jira ? 'epic/01-demo' : 'feat/PRJ-42-demo', graph.tickets[f.id].branch]) {
      graph.epics[1].branch = unknown;
      writeJson(path.join(f.graphDir, 'tickets.json'), graph);
      assert.throws(() => deliverDispatch.build(args, options), /unmatched|ticket PR/);
    }
    graph.epics[1].branch = branch;
    writeJson(path.join(f.graphDir, 'tickets.json'), graph);
    const arch = ['arch-review', ...args.slice(1)];
    assert.strictEqual(deliverDispatch.build(arch, options).role, 'arch-review');
    writeJson(path.join(f.root, '.planning/config.json'), { git: { base_branch: 'main' }, delivery_pipeline: { code_review: 'report' } });
    assert.strictEqual(deliverDispatch.build(arch, options).role, 'arch-review');
    graph.tickets[f.id].branch = branch; delete graph.epics[1];
    writeJson(path.join(f.graphDir, 'tickets.json'), graph);
    assert.throws(() => deliverDispatch.build(args, options), /ticket PR/);
    assert.throws(() => deliverDispatch.build(arch, options), /ticket PR/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('overlapping authority callbacks wait for the unreadable probe to restore lstatSync', async () => {
  assert.notStrictEqual(fs.lstatSync, authorityLstatSync);
  await unreadableAuthorityRun;
  assert.strictEqual(fs.lstatSync, authorityLstatSync);
});

for (const jira of [null, 'PRJ-42']) test(`default hold guards phase architecture builders (${jira})`, async () => {
  await unreadableAuthorityRun;
  await detachedChildRun;
  assert.strictEqual(fs.lstatSync, authorityLstatSync);
  const f = withOriginalPlanning(require('../fixtures/code-review/artifact-fixture.cjs').fixture());
  const artifact = require('../../plugins/delivery-pipeline/scripts/role-artifact.cjs');
  try {
    const branch = jira ? 'feat/PRJ-42-review' : f.branch;
    if (jira) f.git(['branch', '-m', branch]);
    f.graph.epics = { 52: { branch, phaseDir: f.phase, repos: [null], jira } };
    Object.assign(f.graph.tickets['T-52-01'], { epic: branch, branch: 'feat/review-ticket', repo: null, phaseDir: f.phase });
    const config = { git: { base_branch: 'main' } };
    writeJson(path.join(f.root, '.planning/config.json'), config);
    assert.strictEqual(Object.hasOwn(config.delivery_pipeline || {}, 'code_review'), false);
    f.writeGraph();
    const live = () => ({ number: 52, state: 'OPEN', headRefName: branch, headRefOid: f.git(['rev-parse', 'HEAD']),
      baseRefName: 'main', baseRefOid: f.base });
    const options = { cwd: f.root, graphDir: f.graphDir, getPullRequest: live };
    const args = ['arch-review', f.phase, '--phase', '52', '--pr', '52'];
    for (const runtime of ['claude', 'codex']) {
      assert.strictEqual(deliverDispatch.build([...args, '--runtime', runtime], options).role, 'arch-review');
    }
    const advance = round => {
      fs.writeFileSync(path.join(f.root, 'round.txt'), String(round));
      f.git(['add', 'round.txt']); f.git(['commit', '--quiet', '-m', 'round ' + round]);
    };
    advance(1);
    const target = require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs');
    const binding = target.phaseBinding({ graph: f.graph, state: f.state, phase: 52,
      repository: target.repositoryIdentity(f.root), branch, pr: 52, head: live().headRefOid, base: f.base });
    artifact.sealJudgment(f.input(binding, 1, null,
      { review_completeness: 'complete', limitations: [], unresolved_sources: [], findings: [], dispositions: [] }));
    for (const runtime of ['claude', 'codex']) {
      assert.strictEqual(deliverDispatch.build([...args, '--runtime', runtime], options).role, 'arch-review');
    }
    const unknownBranch = jira ? 'epic/52-unmatched' : 'feat/PRJ-42-unmatched';
    f.git(['branch', '-m', unknownBranch]);
    const unknown = { ...options, getPullRequest: () => ({ ...live(), headRefName: unknownBranch }) };
    for (const runtime of ['claude', 'codex']) {
      assert.throws(() => deliverDispatch.build([...args, '--runtime', runtime], unknown),
        /phase code review is unmatched.*delivery_pipeline.code_review.*report.*whole project/);
    }
    f.git(['branch', '-m', branch]);
    advance(2);
    for (const runtime of ['claude', 'codex']) {
      assert.strictEqual(deliverDispatch.build([...args, '--runtime', runtime], options).role, 'arch-review');
    }
  } finally { f.cleanup(); }
});

test('an arch-review build is not refused at the code-review round limit', async () => {
  await unreadableAuthorityRun;
  await detachedChildRun;
  const f = withOriginalPlanning(require('../fixtures/code-review/artifact-fixture.cjs').fixture());
  const artifact = require('../../plugins/delivery-pipeline/scripts/role-artifact.cjs');
  const target = require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs');
  try {
    f.graph.epics = { 52: { branch: f.branch, phaseDir: f.phase, repos: [null], jira: null } };
    Object.assign(f.graph.tickets['T-52-01'], { epic: f.branch, branch: 'feat/review-ticket', repo: null, phaseDir: f.phase });
    writeJson(path.join(f.root, '.planning/config.json'), { git: { base_branch: 'main' } });
    f.writeGraph();
    const live = () => ({ number: 52, state: 'OPEN', headRefName: f.branch, headRefOid: f.git(['rev-parse', 'HEAD']),
      baseRefName: 'main', baseRefOid: f.base });
    const options = { cwd: f.root, graphDir: f.graphDir, getPullRequest: live };
    const args = ['arch-review', f.phase, '--phase', '52', '--pr', '52', '--runtime', 'claude'];
    assert.strictEqual(deliverDispatch.build(args, options).role, 'arch-review');
    const finding = { id: 'fix-source', rule: 'source-error', severity: 'BLOCKER', path: 'source.js', line: 1,
      line_text: fs.readFileSync(path.join(__dirname, '../fixtures/code-review/source.js'), 'utf8').split('\n')[0],
      summary: 'Repair the failing source', failure_scenario: 'A caller receives the wrong result.',
      fix_ticket: { title: 'Repair source', scope: 'Correct the cited failure', files: ['source.js'], depends_on: [] } };
    let prior = null;
    for (let round = 1; round <= 3; round++) {
      const binding = f.advance(round);
      artifact.sealJudgment(f.input(binding, round, prior, { review_completeness: 'complete', limitations: [],
        unresolved_sources: [], findings: [finding], dispositions: [] }));
      prior = f.git(['rev-parse', 'HEAD']);
    }
    f.advance(4);
    assert.strictEqual(deliverDispatch.build(args, options).role, 'arch-review');
    const request = deliverDispatch.build(args, options);
    assert.strictEqual(request.role, 'arch-review');
  } finally { f.cleanup(); }
});

test('fix builds refuse caller-supplied launch fields even when the required file is given', () => {
  for (const [role, required] of [['review-fix', '--review-file'], ['ci-fix', '--failure-file']])
    for (const field of ['--model', '--effort', '--prompt', '--prepared'])
      assert.throws(() => deliverDispatch.parseBuildArgs([role, '01-demo', required, '/tmp/input.json', field, 'x']),
        (error) => error.code === 'BUILD_REFUSED' && /unsupported build field/.test(error.message));
});

function publishFixture({ row = {}, board = {}, manifestName = 'shipyard', tickets = {} } = {}) {
  const f = shipyardFixture();
  writeJson(path.join(f.root, 'plugins', 'delivery-pipeline', '.claude-plugin', 'plugin.json'), { name: manifestName });
  writeJson(path.join(f.graphDir, 'tickets.json'), { tickets: { [f.id]: ticketRow({ title: 'Demo ticket', epic: 'epic/demo', ...row }), ...tickets } });
  writeJson(path.join(f.graphDir, 'delivery-state.json'), { [f.id]: { base: 'main', ...(board.repo && !('repo_resolution' in board) ? { repo_resolution: { repository_root: `${f.root}-checkout` } } : {}), ...board } });
  const calls = [];
  const flags = ['--boundary-store', '/s', '--dispatch-id', 'd', '--artifact', 'a', '--artifact-digest', 'x'];
  const publish = (refusing = {}, extra = flags) => deliverDispatch.publish([f.id, ...extra], {
    cwd: f.root, stateDir: sharedStateDir,
    run(file, args) {
      const [name, arg] = file === process.execPath ? [path.basename(args[0], '.cjs'), args[1]] : [file, args[0]];
      const key = `${name} ${arg}`;
      calls.push({ key, args });
      if (key in refusing) throw Object.assign(new Error('failed'), { stderr: refusing[key] });
      if (key === 'gh label' && `gh label ${args[1]}` in refusing) throw Object.assign(new Error('failed'), { stderr: refusing[`gh label ${args[1]}`] });
      if (key === 'role-artifact read') fs.writeFileSync(args[args.indexOf('--pr-body-out') + 1], refusing.body || 'Ticket: T-01-01\nbody\n');
      return { 'git symbolic-ref': refusing.head ?? `${ticketRow().branch}\n`, 'git log': refusing.empty ? '' : 'c0ffee\n', 'pr-hygiene format': 'feat: Demo ticket\n', 'gh pr': refusing.url ?? 'https://github.com/o/r/pull/77\n',
        'gh label': args[1] === 'list' ? refusing.labels ?? '[]' : '' }[key] || '';
    },
  });
  const keys = () => calls.map((c) => c.key);
  const args = (key) => calls.find((c) => c.key === key).args;
  const arg = (key, flag) => args(key)[args(key).indexOf(flag) + 1];
  return { f, publish, calls, keys, args, arg, ledger: () => require('../../plugins/delivery-pipeline/scripts/pr-ledger.cjs').readLedger(f.graphDir).entries };
}

const PUBLISH_HEAD = ['git symbolic-ref', 'git log', 'scope-gate T-01-01', 'comment-policy check', 'role-artifact validate', 'role-artifact read'];
const PUBLISH_TAIL = ['publish-gate --worktree', 'install-shipyard-git-hook --worktree', 'git push', 'gh pr'];

test('publish runs gates, validation, push, PR and ledger in order, requests no reviewer and records the match', () => {
  const p = publishFixture();
  try {
    assert.equal(p.publish().pr, 77);
    assert.deepEqual(p.keys(), [...PUBLISH_HEAD, ...PUBLISH_TAIL]);
    assert.equal(p.arg('gh pr', '--title'), 'T-01-01: Demo ticket');
    assert.equal(p.arg('gh pr', '--base'), 'main');
    assert.equal(p.args('gh pr').includes('--draft'), true);
    assert.equal(p.arg('publish-gate --worktree', '--base'), 'main');
    assert.equal(p.arg('scope-gate T-01-01', '--graph'), fs.realpathSync(p.f.graphDir));
    assert.equal(p.arg('comment-policy check', '--project-root'), fs.realpathSync(p.f.root));
    assert.equal(p.args('publish-gate --worktree').includes('--working-tree'), false);
    assert.equal(p.arg('publish-gate --worktree', '--head'), 'HEAD');
    assert.equal(p.arg('install-shipyard-git-hook --worktree', '--graph'), fs.realpathSync(p.f.graphDir));
    assert.equal(p.keys().includes('reviewers reinit'), false);
    assert.equal(p.ledger()[p.f.id].number, 77);
  } finally { cleanup(p.f.root); }
});

test('a PR into its epic or onto a same-epic parent branch is created with pdf-review:skip, ensured before the push', () => {
  assert.equal(deliverDispatch.PDF_REVIEW_SKIP, 'pdf-review:skip');
  const parent = { 'T-01-00': { id: 'T-01-00', branch: 'feat/parent-ticket', epic: 'epic/demo' } };
  for (const [base, row, tickets] of [['epic/demo', {}, {}], ['feat/demo-epic', { epic: 'feat/demo-epic' }, {}], ['feat/parent-ticket', {}, parent]]) {
    const p = publishFixture({ row, board: { base }, tickets });
    try {
      assert.equal(p.publish().pr, 77);
      const labelCalls = p.calls.filter((c) => c.key === 'gh label').map((c) => c.args.slice(0, 3));
      assert.deepEqual(labelCalls, [['label', 'list', '--json'], ['label', 'create', 'pdf-review:skip']]);
      assert.equal(deliverDispatch.PDF_REVIEW_SKIP_DESCRIPTION, 'Epic-flow PR: pdf-review runs on the epic PR');
      assert.equal(p.calls.find((c) => c.key === 'gh label' && c.args[1] === 'create').args[p.calls.find((c) => c.key === 'gh label' && c.args[1] === 'create').args.indexOf('--description') + 1], 'Epic-flow PR: pdf-review runs on the epic PR');
      assert.ok(p.keys().lastIndexOf('gh label') < p.keys().indexOf('git push'), 'the label exists before anything is pushed');
      assert.equal(p.arg('gh pr', '--label'), 'pdf-review:skip');
      assert.equal(p.arg('gh pr', '--base'), base);
      assert.equal(p.ledger()[p.f.id].number, 77);
    } finally { cleanup(p.f.root); }
  }
});

test('an existing pdf-review:skip label is reused by exact name and a near match is not', () => {
  const exact = publishFixture({ board: { base: 'epic/demo' } });
  try {
    exact.publish({ labels: JSON.stringify([{ name: 'pdf-review:skip-old' }, { name: 'pdf-review:skip' }]) });
    assert.deepEqual(exact.calls.filter((c) => c.key === 'gh label').map((c) => c.args[1]), ['list']);
    assert.equal(exact.arg('gh pr', '--label'), 'pdf-review:skip');
  } finally { cleanup(exact.f.root); }
  const near = publishFixture({ board: { base: 'epic/demo' } });
  try {
    near.publish({ labels: JSON.stringify([{ name: 'pdf-review:skip-old' }]) });
    assert.deepEqual(near.calls.filter((c) => c.key === 'gh label').map((c) => c.args[1]), ['list', 'create']);
  } finally { cleanup(near.f.root); }
});

test('a PR into the default branch or onto another epic\'s branch carries no pdf-review label and asks for none', () => {
  const other = { 'T-02-00': { id: 'T-02-00', branch: 'feat/other-epic-ticket', epic: 'epic/other' } };
  for (const [board, tickets] of [[{}, {}], [{ base: 'feat/other-epic-ticket' }, other], [{ base: 'ticket/T-09-09-unknown' }, {}]]) {
    const p = publishFixture({ board, tickets });
    try {
      p.publish();
      assert.equal(p.keys().includes('gh label'), false);
      assert.equal(p.args('gh pr').includes('--label'), false);
    } finally { cleanup(p.f.root); }
  }
});

test('a label that cannot be listed or created refuses before the push, with no PR and no ledger entry', () => {
  for (const [refusing, message] of [
    [{ 'gh label list': 'HTTP 403' }, /label pdf-review:skip refused: HTTP 403/],
    [{ labels: 'not json' }, /label pdf-review:skip refused: gh label list returned no label list: not json/],
    [{ 'gh label create': 'HTTP 422' }, /label pdf-review:skip refused: HTTP 422/],
  ]) {
    const p = publishFixture({ board: { base: 'epic/demo' } });
    try {
      assert.throws(() => p.publish(refusing), (error) => error.code === 'PUBLISH_REFUSED' && message.test(error.message));
      assert.equal(p.keys().includes('git push'), false);
      assert.equal(p.keys().includes('gh pr'), false);
      assert.deepEqual(p.ledger(), {});
    } finally { cleanup(p.f.root); }
  }
});

test('publish stops at the first refusal, names it, and runs nothing after it', () => {
  const cases = [
    [{ head: 'other\n' }, /branch check refused: the worktree is on other/, 1], [{ empty: true }, /did-work gate refused/, 2],
    [{ 'scope-gate T-01-01': 'out of scope' }, /scope-gate refused: out of scope/, 3], [{ 'comment-policy check': 'bad' }, /comment-policy refused/, 4],
    [{ 'role-artifact validate': 'stale head' }, /role-artifact refused: stale head/, 5], [{ body: 'no marker\n' }, /marker "Ticket: T-01-01"/, 6],
    [{ 'publish-gate --worktree': 'blocked' }, /publish-gate refused/, 7],
    [{ 'install-shipyard-git-hook --worktree': 'unavailable' }, /install-shipyard-git-hook refused/, 8],
    [{ 'git push': 'rejected' }, /push refused/, 9], [{ url: 'no url\n' }, /no pull request number/, 10],
  ];
  for (const [refusing, message, ran] of cases) {
    const p = publishFixture();
    try {
      assert.throws(() => p.publish(refusing), (error) => error.code === 'PUBLISH_REFUSED' && message.test(error.message));
      assert.deepEqual(p.keys(), [...PUBLISH_HEAD, ...PUBLISH_TAIL].slice(0, ran));
      assert.deepEqual(p.ledger(), {});
    } finally { cleanup(p.f.root); }
  }
  const unresolved = publishFixture({ board: { base: '' } });
  try {
    assert.throws(() => unresolved.publish({}, ['--dispatch-id', 'd']), (error) => error.code === 'USAGE');
    assert.throws(() => unresolved.publish(), (error) => error.code === 'BASE_UNRESOLVED');
    assert.deepEqual(unresolved.keys(), []);
  } finally { cleanup(unresolved.f.root); }
});

test('publish opens a retired-epic child PR against the integration branch without merging the epic in', () => {
  const p = publishFixture({ row: { primary_parent: 'T-00-00', epic: 'epic/demo' }, board: { base: 'main', status: 'pending',
    integration_branch: 'main', epic_retired: { number: 9, branch: 'epic/demo', state: 'MERGED', base: 'main', merge_sha: 'f'.repeat(40) } } });
  try {
    assert.equal(p.publish().base, 'main');
    assert.equal(p.arg('gh pr', '--base'), 'main');
    assert.equal(p.arg('publish-gate --worktree', '--base'), 'main');
    assert.equal(p.keys().includes('base-merge T-01-01'), false);
  } finally { cleanup(p.f.root); }
});

test('publish merges the base in only for a primary parent on the epic, and renders and checks a target-project title with the repo', () => {
  for (const [row, board, merges] of [[{ primary_parent: 'T-00-00' }, { base: 'epic/demo' }, true], [{ primary_parent: 'T-00-00' }, {}, false], [{}, { base: 'epic/demo' }, false]]) {
    const p = publishFixture({ row, board, manifestName: 'target' });
    try {
      p.publish();
      assert.equal(p.keys().includes('base-merge T-01-01'), merges);
      if (!merges) continue;
      const at = (key) => p.keys().indexOf(key);
      assert.ok(at('role-artifact read') < at('base-merge T-01-01') && at('base-merge T-01-01') < at('publish-gate --worktree') && at('publish-gate --worktree') < at('git push'));
      assert.equal(p.ledger()[p.f.id].head, p.args('git push')[3]);
      assert.equal(p.ledger()[p.f.id].head, p.arg('gh pr', '--head'));
    } finally { cleanup(p.f.root); }
  }
  const p = publishFixture({ row: { jira: 'PRJ-7', type: 'fix' }, board: { repo: 'o/r' }, manifestName: 'target' });
  try {
    p.publish();
    assert.deepEqual(p.keys(), [...PUBLISH_HEAD, 'pr-hygiene format', 'pr-hygiene check', ...PUBLISH_TAIL]);
    for (const key of ['pr-hygiene format', 'pr-hygiene check', 'gh pr']) assert.equal(p.arg(key, '--repo'), 'o/r');
    assert.equal([p.arg('pr-hygiene format', '--type'), p.arg('pr-hygiene format', '--jira')].join(), 'fix,PRJ-7');
    assert.equal(p.arg('pr-hygiene check', '--jira'), 'PRJ-7');
    assert.equal([p.arg('pr-hygiene check', '--title'), p.arg('gh pr', '--title')].join(), 'feat: Demo ticket,feat: Demo ticket');
    assert.equal(p.ledger()[p.f.id].repo, 'o/r');
    assert.equal([p.arg('pr-hygiene check', '--project-root'), p.arg('publish-gate --worktree', '--project-root')].join(), `${p.f.root}-checkout,${fs.realpathSync(p.f.root)}`);
  } finally { cleanup(p.f.root); }
  const keyless = publishFixture({ manifestName: 'target' });
  try {
    keyless.publish();
    assert.equal(keyless.args('pr-hygiene check').includes('--jira'), false);
  } finally { cleanup(keyless.f.root); }
  const refused = publishFixture({ manifestName: 'target' });
  try {
    assert.throws(() => refused.publish({ 'pr-hygiene check': 'leaked id' }), /pr-hygiene refused: leaked id/);
    assert.equal(refused.keys().includes('git push'), false);
  } finally { cleanup(refused.f.root); }
});

test('publish refuses a repository ticket without a resolved checkout, and reports an open PR whose ledger write failed', () => {
  const unresolved = publishFixture({ board: { repo: 'o/r', repo_resolution: null }, manifestName: 'target' });
  try {
    assert.throws(() => unresolved.publish(), (error) => error.code === 'PUBLISH_REFUSED' && /no checkout of it is resolved/.test(error.message));
    assert.deepEqual(unresolved.keys(), []);
  } finally { cleanup(unresolved.f.root); }
  const p = publishFixture();
  try {
    require('../../plugins/delivery-pipeline/scripts/pr-ledger.cjs').recordPr({ graphDir: p.f.graphDir, ticket: p.f.id, number: 5, head: ticketRow().branch });
    assert.throws(() => p.publish(), (error) => error.code === 'PUBLISH_REFUSED' && /^deliver-dispatch: PR #77 is already open; ledger not recorded: .*PR #5/.test(error.message) && !/--replace/.test(error.message));
    assert.equal(p.keys().includes('reviewers reinit'), false);
  } finally { cleanup(p.f.root); }
});

const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');

test('publish old argv cannot publish a protected ticket from another graph', () => {
  const p = publishFixture();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-other-graph-'));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ ...originalUserInfo(), homedir: other });
  try {
    const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
    const graph = path.join(p.f.root, '.planning', 'other');
    fs.mkdirSync(graph);
    fs.copyFileSync(path.join(p.f.graphDir, 'tickets.json'), path.join(graph, 'tickets.json'));
    createRunController().beginEpic(bindEpic({ graphDir: graph, phase: 1 }));
    assert.throws(() => p.publish(), /owner|protect/i);
    assert.deepEqual(p.keys(), []);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(other, p.f.root);
  }
});

epicDispatchTest('aggregate epic PR shell refuses an unbound draft creation on a protected phase', () => {
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-unbound-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const f = aggregateFixture(area, true);
    const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
    createRunController().beginEpic(bindEpic({ graphDir: f.graphDir, phase: 1 }));
    const result = spawnSync('bash', [path.join(scripts, 'epic-branch.sh'), 'pr', f.epicA, 'main',
      '--graph', f.graphDir, '--phase', '1', '--repo', f.repo], {
      cwd: f.root, encoding: 'utf8', timeout: 10000, env: { ...f.env, AGGREGATE_SCRIPTS: undefined },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /binding|owner/i);
    assert.equal(fs.existsSync(f.effects), false);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(area);
  }
});

function publishFixtureClaim(f, area, mode) {
  const branch = 'ticket/T-01-01-demo';
  const epic = 'epic/demo';
  const parent = 'T-01-02';
  const child = f.id;
  const parentBranch = 'ticket/T-01-02-parent';
  const repository = 'acme/demo';
  const project = fs.realpathSync(f.root);
  const graphDir = fs.realpathSync(f.graphDir);
  git(project, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
  const preparedHead = git(project, 'rev-parse', 'HEAD');
  git(project, 'branch', epic);
  const worktree = path.join(area, 'ticket');
  git(project, 'worktree', 'add', '-qb', branch, worktree);
  fs.writeFileSync(path.join(worktree, 'src', 'thing.js'), 'module.exports = 3;\n');
  git(worktree, 'add', 'src/thing.js');
  git(worktree, 'commit', '-qm', 'ticket change');
  const initialHead = git(worktree, 'rev-parse', 'HEAD');
  const baseOid = git(project, 'commit-tree', `${preparedHead}^{tree}`, '-p', preparedHead, '-m', 'parent landing');
  git(project, 'update-ref', `refs/heads/${epic}`, baseOid);
  git(project, 'update-ref', `refs/remotes/origin/${epic}`, baseOid);
  const stacked = mode === 'stack-transition';
  const originalBase = stacked ? parentBranch : epic;
  const originalBaseOid = stacked ? preparedHead : baseOid;
  if (stacked) git(project, 'update-ref', 'refs/remotes/origin/' + parentBranch, preparedHead);
  const declared = {
    [child]: ticketRow({ title: 'Demo ticket', branch, epic, pr_base: parentBranch, primary_parent: parent, depends_on: [parent] }),
    [parent]: ticketRow({ title: 'Parent ticket', branch: parentBranch, epic, pr_base: epic }),
  };
  writeJson(path.join(graphDir, 'tickets.json'), { tickets: declared });
  const { bindEpic, bindEffectTarget, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const { createGraphRunStore } = require(path.join(scripts, 'run-store.cjs'));
  const scope = bindEpic({ graphDir, phase: 1 });
  const controller = createRunController({ leaseTtlMs: 120000 });
  const owner = controller.beginEpic(scope);
  const claim = 'successor-' + crypto.randomUUID();
  const launch = 'dd-' + crypto.randomUUID();
  const stateDir = path.join(area, 'dispatch');
  const pid = 2147483647;
  const { createDispatchBoundary, createDurableRecorder } = require(path.join(scripts, 'dispatch-boundary.cjs'));
  const roleArtifact = require(path.join(scripts, 'role-artifact.cjs'));
  const recorder = createDurableRecorder(path.join(area, 'receipts'));
  const boundary = createDispatchBoundary({ recorder, adapters: { claude: {
    launch(resolution) {
      const launch_id = 'publish-fixture-launch';
      const verified = { boundary: 'adr-014.dispatch-boundary', status: 'verified', launch_id,
        dispatch_id: resolution.dispatch_id, policy_hash: resolution.policy_hash };
      return { receipt_type: 'adr-014.application', runtime: 'claude', role: 'executor', launch_id,
        dispatch_id: resolution.dispatch_id, policy_hash: resolution.policy_hash, requested_model: resolution.requested_model,
        requested_effort: resolution.requested_effort, applied_model: resolution.model, applied_effort: resolution.effort,
        observed_model: resolution.model, observed_effort: resolution.effort, compliance: 'verified', compliance_proof: verified };
    },
  } } });
  const { receipt } = boundary.dispatch({ runtime: 'claude', role: 'executor', signals: {} }, { ticket: child });
  fs.writeFileSync(path.join(worktree, roleArtifact.PR_BODY_NAME), `Ticket: ${child}\n\nDemo publish body.\n`);
  fs.writeFileSync(path.join(worktree, roleArtifact.EVIDENCE_NAME), 'Verification evidence\n');
  const artifact = roleArtifact.seal({ ticket: child, role: 'executor', worktreePath: worktree, base: originalBase,
    recorder, dispatchId: receipt.dispatch_id, result: { status: 'committed', id: child, summary: 'Complete', blocking_count: 0 } });
  const output = path.join(stateDir, launch, 'result.jsonl');
  writeJson(path.join(stateDir, launch, 'record.json'), { dispatch_id: launch, role: 'executor', ticket: child,
    attempt: claim, pid, graph_dir: graphDir, boundary_store: recorder.storeDir, result: output });
  fs.writeFileSync(output, JSON.stringify({ ...artifact, id: child, status: 'committed', dispatch_id: receipt.dispatch_id,
    boundary_store: recorder.storeDir }) + '\n');

  const handoff = {
    status: 'verified', outcome: 'external', repository, epic, intentId: 'original-merge',
    parent: { ticket: parent, number: 30, branch: parentBranch, headOid: preparedHead },
    landingOid: baseOid, target: epic, targetOid: baseOid, targetRef: 'refs/remotes/origin/' + epic,
    children: { [child]: { status: 'absent' } }, childBases: { [child]: epic },
  };
  const predecessor = controller.reserveEffect(owner.binding, { intentId: claim, action: 'create',
    target: bindEffectTarget({ worktree, branch, ticket: child, managedWorktree: worktree }), base: originalBaseOid });
  assert.equal(controller.linkEffect(owner.binding, claim).granted, true);
  controller.updateEpic(owner.binding, checkpoint => {
    checkpoint.handoff[parent] = handoff;
    checkpoint.recovery.admission = { attempts: { [claim]: {
      kind: 'successor', attempt: claim, status: 'native', epoch: owner.binding.epoch, worktree, repository: 'github:' + repository,
      checkout: { root: project, common: owner.binding.repository, slug: repository },
      ticket: child, branch: 'refs/heads/' + branch, head: preparedHead, dispatch_id: launch, detached_pid: pid,
      dispatched: 'linked', fingerprint: predecessor.claim.fingerprint,
      plan: crypto.createHash('sha256').update(fs.readFileSync(path.join(project, declared[child].plan))).digest('hex'),
      base: { base: originalBase, ref: 'refs/remotes/origin/' + originalBase, oid: originalBaseOid,
        handoff_digest: stacked ? null : require(path.join(scripts, 'run-store.cjs')).digest(handoff), inherited: {},
        proof: stacked ? { kind: 'open-parent', ticket: parent, number: 30, branch: parentBranch } : null },
    } } };
  });
  const state = {
    [parent]: { status: 'merged', branch: parentBranch, matched_by: 'head', ready: true, base: epic, base_oid: baseOid,
      pr: 30, pr_branch: parentBranch, pr_binding: { number: 30, branch: parentBranch, ticket: parent, repo: repository },
      head_sha: preparedHead, merged_into: epic, merge_sha: baseOid },
    [child]: { status: 'pending', branch, matched_by: null, ready: true, base: epic, base_oid: baseOid },
  };
  publishEpicFixture(project, graphDir, declared, state, createGraphRunStore(graphDir));
  const remotePr = (number, source, sha, body, state = 'open') => ({
    number, state, draft: state === 'open', title: number === 30 ? parent : child + ': Demo',
    html_url: `https://github.com/${repository}/pull/${number}`, body,
    head: { ref: source, sha, repo: { full_name: repository } },
    base: { ref: epic, sha: baseOid, repo: { full_name: repository } },
    ...(number === 30 ? { merged: true, merge_commit_sha: baseOid } : {}),
  });
  const pulls = [remotePr(30, parentBranch, preparedHead, `Ticket: ${parent}`, 'closed')];
  let remoteHead, label, interrupted = false, ledgerFailed = false;
  const calls = [];
  const intent = 'publish-' + claim;
  let binding = owner.binding;
  const fake = {
    cwd: worktree, stateDir, get env() { return { SHIPYARD_EPIC_BINDING: JSON.stringify(binding) }; },
    recordPr(input) {
      if (mode === 'ledger-failure' && !ledgerFailed) {
        ledgerFailed = true;
        throw new Error('injected ledger failure before recordPr');
      }
      return require(path.join(scripts, 'pr-ledger.cjs')).recordPr(input);
    },
    run(file, args) {
      if (file === 'git') {
        if (args[0] === 'ls-remote') {
          const ref = args.at(-1), oid = ref === `refs/heads/${epic}` ? baseOid : remoteHead;
          return oid ? `${oid}\t${ref}\n` : '';
        }
        if (args[0] === 'push') {
          calls.push('push');
          const [oid, ref] = args.at(-1).split(':');
          assert.equal(ref, 'refs/heads/' + branch);
          assert.equal(controller.readEffect(controller.attachEpic(graphDir, binding, { publication: true }), intent).claim.progress.head, oid);
          remoteHead = oid;
          git(worktree, 'update-ref', 'refs/remotes/origin/' + branch, oid);
          if (mode === 'lost-push' && !interrupted) {
            interrupted = true;
            throw new Error('lost push acknowledgement');
          }
          return '';
        }
        if (args[0] === 'branch' && args[1] === '--set-upstream-to') {
          git(worktree, 'config', `branch.${branch}.remote`, 'origin');
          git(worktree, 'config', `branch.${branch}.merge`, `refs/heads/${branch}`);
          return '';
        }
        return git(worktree, ...args);
      }
      const flag = name => args[args.indexOf(name) + 1];
      if (file === 'gh') {
        if (args.includes(`repos/${repository}/pulls`)) {
          assert.ok(args.includes('--paginate'));
          assert.ok(!args.includes('--slurp'));
          assert.ok(args.includes('sort=created'));
          assert.ok(args.includes('direction=asc'));
          assert.match(flag('--jq'), /\| @json$/);
          return [pulls.slice(0, 1), pulls.slice(1)].map(page => JSON.stringify(page)).join('\n');
        }
        if (args.includes(`repos/${repository}/labels`)) return JSON.stringify([label ? [{ name: label }] : []]);
        if (args[0] === 'api') return JSON.stringify(pulls.find(pr => args.includes(`repos/${repository}/pulls/${pr.number}`)));
        if (args[0] === 'label') {
          calls.push('label');
          label = args[2];
          return '';
        }
        assert.deepEqual(args.slice(0, 2), ['pr', 'create']);
        calls.push('create');
        pulls.push(remotePr(77, flag('--head'), remoteHead, fs.readFileSync(flag('--body-file'), 'utf8')));
        if (mode === 'lost-create' && !interrupted) {
          interrupted = true;
          throw new Error('lost create acknowledgement');
        }
        return pulls.at(-1).html_url;
      }
      const script = path.basename(args[0]);
      const current = controller.attachEpic(graphDir, binding, { publication: true });
      if (script === 'base-merge.cjs') {
        if (args.includes('--publish-capabilities')) {
          if (mode === 'unsupported') throw new Error('unsupported flags');
          return JSON.stringify({ stages: ['pre-pr-merge', 'pre-pr-reconcile'] });
        }
        const stage = flag('--stage');
        calls.push(stage);
        assert.equal(flag('--publish-intent'), intent);
        const subject = { stage, ticket: child, worktree, base: epic };
        const before = controller.readPublishRepair(current, intent, subject);
        assert.equal(before.initial_head, initialHead);
        if (stage === 'pre-pr-merge') {
          git(worktree, 'merge', '-q', '--no-edit', baseOid);
          if (mode === 'lost-repair' && !interrupted) {
            interrupted = true;
            throw new Error('repair changed HEAD before its durable result');
          }
          if (mode === 'missing-result') return '';
        }
        controller.recordPublishRepair(current, intent, subject, {
          disposition: 'applied', head: git(worktree, 'rev-parse', 'HEAD'), base: baseOid,
        });
        return '';
      }
      if (script === 'role-artifact.cjs') {
        return execFileSync(file, args, { cwd: worktree, encoding: 'utf8' });
      }
      if (script === 'reviewers.cjs') assert.fail('publication must not run reviewers.cjs');
      return '';
    },
  };
  const publishArgs = [child, '--graph-dir', graphDir, '--claim', claim, '--boundary-store', recorder.storeDir,
    '--dispatch-id', receipt.dispatch_id, '--artifact', artifact.artifact_ref, '--artifact-digest', artifact.artifact_digest];
  return { calls, branch, graphDir, intent, controller, get binding() { return binding; },
    fixture: { worktree, claim, stateDir, publishArgs, preparedHead },
    publish: () => deliverDispatch.publish(publishArgs, fake),
    reconcile: () => deliverDispatch.main(['publish-reconcile', child, '--graph-dir', graphDir, '--claim', claim], { write() {} }, fake),
    takeover() {
      const { epicKey } = require(path.join(scripts, 'run-store.cjs'));
      createGraphRunStore(graphDir).transact(state => {
        const previous = state.epics[epicKey(binding)].owner;
        previous.expires_at = Date.now() - 1;
        previous.acquired_at = previous.heartbeat_at = previous.expires_at - 1;
      });
      const successor = createRunController({ reconcileEpic: ({ owner }) => ({
        lease_id: owner.lease_id, epoch: owner.epoch, owner_quiescent: true, local_effects_accounted: true,
        evidence: { fixture: 'prior publish runner exited' },
      }) }).beginEpic(scope);
      binding = successor.binding;
    },
  };
}

for (const interruption of ['none', 'stack-transition', 'lost-repair', 'missing-result', 'lost-push', 'lost-create', 'ledger-failure']) {
  epicDispatchTest(`publish fallback recovers one repair, push and draft after ${interruption}`, async () => {
    const f = shipyardFixture();
    const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-recovery-')));
    const originalUserInfo = os.userInfo;
    os.userInfo = () => ({ homedir: area });
    try {
      const p = publishFixtureClaim(f, area, interruption);
      if (!['none', 'stack-transition'].includes(interruption)) {
        await assert.rejects(() => p.publish(), /acknowledgement|repair changed|ledger failure|did not record/);
        const old = p.binding;
        p.takeover();
        assert.throws(() => p.controller.attachEpic(p.graphDir, old, { publication: true }), { code: 'SESSION_FENCED' });
        await p.reconcile();
      }
      assert.equal((await p.publish()).pr, 77);
      assert.equal((await p.publish()).pr, 77);
      const ledger = require(path.join(scripts, 'pr-ledger.cjs')).readLedger(p.graphDir).entries[f.id];
      assert.deepEqual([ledger.number, ledger.head, ledger.repo], [77, p.branch, 'acme/demo']);
      assert.deepEqual(p.calls, ['pre-pr-merge', ...(['lost-repair', 'missing-result'].includes(interruption) ? ['pre-pr-reconcile'] : []),
        'label', 'push', 'create']);
      const settled = p.controller.readEffect(p.controller.attachEpic(p.graphDir, p.binding, { publication: true }), p.intent).claim;
      assert.deepEqual(settled.settlement.evidence, { pr: 77, head: settled.progress.head, ledger: true });
      assert.equal('reinit' in settled.progress, false);
    } finally {
      os.userInfo = originalUserInfo;
      cleanup(f.root, area);
    }
  });
}

epicDispatchTest('publish refuses a prior-owner result without an applied native receipt', async () => {
  const f = shipyardFixture();
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-prior-owner-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const p = publishFixtureClaim(f, area, 'none');
    p.takeover();
    await assert.rejects(async () => p.publish(), /prior-epoch publication requires a positively settled executor receipt/);
    const current = p.controller.attachEpic(p.graphDir, p.binding, { publication: true });
    assert.deepEqual(p.controller.readEffect(current, p.intent), { local: null, claim: null });
    assert.deepEqual(p.calls, []);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(f.root, area);
  }
});

test('aggregate readiness recovers a legacy selector only for its saved base', () => {
  const { aggregateReadyIntent } = deliverDispatch;
  const { digest } = require(path.join(scripts, 'run-store.cjs'));
  const repository = 'github:acme/demo', ref = 'refs/heads/epic/demo', baseRef = 'refs/heads/main';
  const head = 'a'.repeat(40), baseOid = 'b'.repeat(40), movedBase = 'c'.repeat(40), pr = 77;
  const subject = [repository, ref, baseRef, pr, head];
  const legacy = 'aggregate-ready-' + digest(subject);
  const readEffect = id => id === legacy ? { local: { operation: { details: { baseOid } } } } : { local: null };
  assert.equal(aggregateReadyIntent({ repository, ref, baseRef, pr, head, baseOid }, readEffect), legacy);
  assert.equal(aggregateReadyIntent({ repository, ref, baseRef, pr, head, baseOid: movedBase }, readEffect),
    'aggregate-ready-' + digest([...subject, movedBase]));
});

epicDispatchTest('publish holds a fallback when the repair helper cannot prove it supports the reserved stage', async () => {
  const f = shipyardFixture();
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-unsupported-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const p = publishFixtureClaim(f, area, 'unsupported');
    await assert.rejects(() => p.publish(), { code: 'REPAIR_UNVERIFIED' });
    assert.deepEqual(p.calls, []);
    const current = p.controller.attachEpic(p.graphDir, p.binding, { publication: true });
    assert.equal(p.controller.readEffect(current, p.intent).claim.status, 'linked');
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(f.root, area);
  }
});

function aggregateFixture(area, tracked, { branch, meta, config, targetProject } = {}) {
  const root = initRepo(path.join(area, 'project'));
  const graphDir = path.join(root, '.planning', 'graph');
  const repo = 'acme/demo';
  const epicA = branch || 'epic/demo';
  const epicB = 'epic/disjoint';
  if (!targetProject) writeShipyardManifest(root);
  writeJson(path.join(root, '.planning', 'config.json'), { git: { base_branch: 'main' }, ...config });
  writeJson(path.join(graphDir, 'tickets.json'), {
    ...(meta && { epics: { 1: { branch: epicA, base: null, repos: [null], ...meta } } }),
    tickets: {
      'T-01-01': ticketRow({ title: meta ? 'Add search filters' : 'Aggregate A', epic: epicA }),
      ...(meta && { 'T-01-02': ticketRow({ title: 'Patch a crash on load', epic: epicA, branch: 'ticket/T-01-02-fix' }) }),
      'T-02-01': ticketRow({ title: 'Aggregate B', phase: 2, epic: epicB, branch: 'ticket/T-02-01-demo' }),
    },
  });
  if (!tracked) fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n.planning/\n');
  fs.writeFileSync(path.join(root, 'product.txt'), 'base\n');
  commitAll(root, 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  for (const epic of [epicA, epicB]) {
    git(root, 'checkout', '-qb', epic);
    fs.appendFileSync(path.join(root, 'product.txt'), epic + '\n');
    commitAll(root, 'integration change');
    git(root, 'checkout', '-q', 'main');
  }
  const head = git(root, 'rev-parse', epicA);
  const headB = git(root, 'rev-parse', epicB);
  git(root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
  const preload = path.join(area, 'authority.cjs');
  fs.writeFileSync(preload, `
    require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(area)} });
    const data = process.env.AGGREGATE_SCRIPTS;
    if (data) {
      const review = require.resolve(data + '/phase-code-review.cjs');
      const archive = require.resolve(data + '/role-artifact.cjs');
      require(review); require(archive);
      const realOwed = require.cache[review].exports.pdfReviewOwed;
      require.cache[review].exports = { ...require.cache[review].exports,
        status: () => ({}), evaluateGate: () => ({ ok: !process.env.AGGREGATE_GATE_HELD }),
        pdfReviewOwed: function (input, options) {
          const states = (process.env.AGGREGATE_PDF_STATES || '').split(',').filter(Boolean);
          if (!states.length) return realOwed(input, options);
          const fs = require('node:fs');
          const counter = process.env.AGGREGATE_PDF_COUNTER;
          const seen = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
          fs.writeFileSync(counter, String(seen + 1));
          const state = states[Math.min(seen, states.length - 1)];
          return { state, reason: 'pdf_review_' + state, pr: input.pr, head: '' };
        } };
      require.cache[archive].exports = { ...require.cache[archive].exports,
        currentArchitectureVerdict: args => process.env.AGGREGATE_VERDICT_HELD ? null : ({ authenticated: true, verdict: 'conform',
          head: args.head, base_commit: args.baseCommit, pr: args.pr }) };
    }
  `);
  const gitBin = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const model = path.join(area, 'remote.json');
  const effects = path.join(area, 'effects.log');
  writeJson(model, { repo, refs: { main: base, [epicA]: head, [epicB]: headB }, pulls: [] });
  const source = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const args = process.argv.slice(2);
const model = process.env.AGGREGATE_MODEL;
const data = JSON.parse(fs.readFileSync(model, 'utf8'));
const reply = value => process.stdout.write(JSON.stringify(value));
if (path.basename(process.argv[1]) === 'git') {
  if (args.includes('ls-remote')) {
    const ref = args.at(-1), oid = data.refs[ref.slice(11)];
    if (oid) process.stdout.write(oid + '\\t' + ref + '\\n');
  } else process.exit(cp.spawnSync(${JSON.stringify(gitBin)}, args, { stdio: 'inherit' }).status);
} else {
  const endpoint = args.find(arg => arg.startsWith('repos/'));
  const flag = name => args[args.indexOf(name) + 1];
  if (args[0] === 'api' && endpoint === 'repos/' + data.repo + '/pulls') reply(data.pulls);
  else if (args[0] === 'api' && endpoint?.includes('/pulls/')) {
    const pr = data.pulls.find(row => endpoint.endsWith('/' + row.number));
    if (!pr) process.exit(44);
    reply(pr);
  } else if (args[0] === 'api' && endpoint?.includes('/compare/')) {
    reply({ ahead_by: process.env.AGGREGATE_NO_DIFF ? 0 : 1, base_commit: { sha: data.refs.main } });
  } else if (args[0] === 'pr' && ['create', 'ready'].includes(args[1])) {
    if (flag('--repo') !== data.repo) process.exit(9);
    let kind = args[1];
    let row;
    if (kind === 'create') {
      const head = flag('--head'), base = flag('--base');
      const number = Math.max(76, ...data.pulls.map(pr => pr.number)) + 1;
      const ref = branch => ({ ref: branch, sha: data.refs[branch], repo: { full_name: data.repo } });
      row = { number, state: 'open', draft: true, title: flag('--title'), html_url: 'https://github.com/' + data.repo + '/pull/' + number,
        body: fs.readFileSync(flag('--body-file'), 'utf8'), head: ref(head), base: ref(base),
        labels: args.flatMap((arg, i) => arg === '--label' ? [args[i + 1]] : []) };
      data.pulls.push(row);
    } else {
      row = data.pulls.find(row => row.number === Number(args[2]));
      if (args.includes('--undo')) {
        if (!row || row.draft) process.exit(8);
        kind = 'undo';
        row.draft = true;
      } else {
        if (!row?.draft) process.exit(8);
        row.draft = false;
        if (process.env.AGGREGATE_MOVE_ON_READY) data.refs[row.head.ref] = 'f'.repeat(40);
      }
    }
    fs.writeFileSync(model + '.next', JSON.stringify(data));
    fs.renameSync(model + '.next', model);
    fs.appendFileSync(process.env.AGGREGATE_EFFECTS, kind + ' ' + row.number + '\\n');
    if (process.env.AGGREGATE_BARRIER === kind) {
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 1500 && !fs.existsSync(process.env.AGGREGATE_RELEASE); i++) Atomics.wait(wait, 0, 0, 20);
    }
    if (process.env.AGGREGATE_LOST === kind) process.exit(65);
    process.stdout.write(row.html_url);
  } else if (args[0] === 'pr' && args[1] === 'checks') {
    if (process.env.AGGREGATE_CHECKS_FAIL) {
      process.stderr.write('HTTP 502');
      process.exitCode = 1;
    } else {
      process.stdout.write(process.env.AGGREGATE_CHECKS || '[{"name":"ci","state":"SUCCESS","bucket":"pass"}]');
      process.exitCode = Number(process.env.AGGREGATE_CHECKS_EXIT || 0);
    }
  } else if (args[0] === 'pr' && args[1] === 'view') {
    fs.appendFileSync(process.env.AGGREGATE_EFFECTS + '.reads', 'view ' + args[2] + '\\n');
    const row = data.pulls.find(row => row.number === Number(args[2]));
    if (!row) process.exit(1);
    reply({ state: row.state.toUpperCase(), headRefOid: row.head.sha, labels: (row.labels || []).map(name => ({ name })),
      comments: (data.comments || {})[row.number] || [] });
  } else process.exit(7);
}
`;
  const bin = path.join(area, 'bin');
  fs.mkdirSync(bin);
  for (const name of ['git', 'gh']) fs.writeFileSync(path.join(bin, name), source, { mode: 0o755 });
  const env = {
    ...process.env, PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
    AGGREGATE_SCRIPTS: scripts, AGGREGATE_MODEL: model, AGGREGATE_EFFECTS: effects,
  };
  return { root, graphDir, repo, epicA, epicB, env, head, headB, effects };
}

for (const fixture of [
  {
    name: 'neutral',
    branch: 'feat/sample-phase',
    meta: { phaseDir: '01-sample-phase' },
    title: 'feat: sample phase',
  },
  {
    name: 'configured',
    branch: 'feat/second-phase',
    meta: { phaseDir: '01-second-phase', jira: 'MYD-9' },
    config: { pipeline: { pr_title_format: '[{jira}] {type}: {subject}' } },
    title: '[MYD-9] feat: second phase',
  },
  {
    name: 'keyed target project',
    branch: 'feat/MYD-12-keyed-phase',
    meta: { phaseDir: '01-keyed-phase', jira: 'MYD-12' },
    targetProject: true,
    title: 'feat: keyed phase',
  },
  {
    name: 'legacy',
    branch: 'epic/03-legacy-phase',
    title: 'epic: 03-legacy-phase integration',
    legacy: true,
  },
]) {
  epicDispatchTest(`aggregate epic PR shell preserves the ${fixture.name} title and body with an owner binding`, () => {
    const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-format-')));
    const originalUserInfo = os.userInfo;
    os.userInfo = () => ({ homedir: area });
    try {
      const f = aggregateFixture(area, true, fixture);
      const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
      const { binding } = createRunController().beginEpic(bindEpic({ graphDir: f.graphDir, phase: 1 }));
      const result = spawnSync('bash', [path.join(scripts, 'epic-branch.sh'), 'pr', f.epicA, 'main',
        '--graph', f.graphDir, '--phase', '1', '--binding', binding.lease_id, '--repo', f.repo], {
        cwd: f.root, encoding: 'utf8', timeout: 10000,
        env: { ...f.env, AGGREGATE_SCRIPTS: undefined, SHIPYARD_EPIC_BINDING: JSON.stringify(binding) },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), '77');
      assert.equal(fs.readFileSync(f.effects, 'utf8'), 'create 77\n');
      const [pr] = JSON.parse(fs.readFileSync(f.env.AGGREGATE_MODEL, 'utf8')).pulls;
      assert.equal(pr.title, fixture.title);
      if (fixture.legacy) {
        assert.match(pr.body, /^Integration branch for the 03-legacy-phase epic\./);
        assert.match(pr.body, /^Epic: epic\/03-legacy-phase$/m);
      } else {
        assert.match(pr.body, /^- Add search filters\n- Patch a crash on load$/m);
        assert.doesNotMatch(pr.body, /T-\d{2}-\d{2}|phase \d|shipyard|gsd|conveyor/i);
      }
    } finally {
      os.userInfo = originalUserInfo;
      cleanup(area);
    }
  });
}

function unboundShell(f, action, ...rest) {
  return spawnSync('bash', [path.join(scripts, 'epic-branch.sh'), action, ...rest], {
    cwd: f.root, encoding: 'utf8', timeout: 10000, env: { ...f.env, AGGREGATE_SCRIPTS: undefined },
  });
}

epicDispatchTest('aggregate epic PR shell opens one draft without an epic record', () => {
  for (const fixture of [
    { branch: 'feat/sample-phase', meta: { phaseDir: '01-sample-phase' }, title: 'feat: sample phase' },
    { branch: 'epic/03-legacy-phase', title: 'epic: 03-legacy-phase integration', legacy: true },
  ]) {
    const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-ordinary-')));
    const originalUserInfo = os.userInfo;
    os.userInfo = () => ({ homedir: area });
    try {
      const f = aggregateFixture(area, true, fixture);
      const args = ['pr', f.epicA, 'main', '--graph', f.graphDir, '--phase', '1', '--repo', f.repo];
      const first = unboundShell(f, ...args);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout.trim(), '77');
      assert.equal(fs.readFileSync(f.effects, 'utf8'), 'create 77\n');
      const [pr] = JSON.parse(fs.readFileSync(f.env.AGGREGATE_MODEL, 'utf8')).pulls;
      assert.equal(pr.draft, true);
      assert.equal(pr.title, fixture.title);
      assert.deepEqual(pr.labels, []);
      if (!fixture.legacy) assert.match(pr.body, /^- Add search filters\n- Patch a crash on load$/m);
      const second = unboundShell(f, ...args);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), '77');
      assert.equal(fs.readFileSync(f.effects, 'utf8'), 'create 77\n');
    } finally {
      os.userInfo = originalUserInfo;
      cleanup(area);
    }
  }
});

epicDispatchTest('aggregate epic PR shell prints nothing when an unbound epic has no commit ahead', () => {
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-ordinary-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const f = aggregateFixture(area, true);
    const result = spawnSync('bash', [path.join(scripts, 'epic-branch.sh'), 'pr', f.epicA, 'main',
      '--graph', f.graphDir, '--phase', '1', '--repo', f.repo], {
      cwd: f.root, encoding: 'utf8', timeout: 10000, env: { ...f.env, AGGREGATE_SCRIPTS: undefined, AGGREGATE_NO_DIFF: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no-diff-yet/);
    assert.equal(fs.existsSync(f.effects), false);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(area);
  }
});

epicDispatchTest('aggregate epic PR shell refuses an unbound call for a branch the graph does not know', () => {
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-ordinary-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const f = aggregateFixture(area, true);
    const result = unboundShell(f, 'pr', 'epic/unknown', 'main', '--graph', f.graphDir, '--repo', f.repo);
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(f.effects), false);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(area);
  }
});

function withUnboundEpic(body, { create = true, fixture = {} } = {}) {
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-ordinary-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const f = aggregateFixture(area, true, fixture);
    const flags = ['--graph', f.graphDir, '--phase', '1', '--repo', f.repo];
    const run = (action, env, ...rest) => spawnSync('bash', [path.join(scripts, 'epic-branch.sh'), action, ...rest],
      { cwd: f.root, encoding: 'utf8', timeout: 60000, env: { ...f.env, ...env } });
    if (create) {
      const opened = run('pr', { AGGREGATE_SCRIPTS: undefined }, f.epicA, 'main', ...flags);
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(opened.stdout.trim(), '77');
    }
    const ready = (head = f.head, env = {}) => run('ready', env, f.epicA, '--pr', '77', '--head', head, ...flags);
    const log = () => fs.existsSync(f.effects) ? fs.readFileSync(f.effects, 'utf8') : '';
    const pulls = () => JSON.parse(fs.readFileSync(f.env.AGGREGATE_MODEL, 'utf8')).pulls;
    return body({ f, ready, log, pulls });
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(area);
  }
}

epicDispatchTest('aggregate epic PR shell readies an unbound epic PR on a reviewed head', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const first = ready();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), '77');
    assert.equal(log(), 'create 77\nready 77\n');
    assert.equal(pulls()[0].draft, false);
    const second = ready();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stdout.trim(), '77');
    assert.equal(log(), 'create 77\nready 77\n');
  });
});

epicDispatchTest('aggregate epic PR shell keeps an unbound epic PR draft when the code review term holds', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_GATE_HELD: '1' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /current phase code and architecture review evidence/);
    assert.equal(log(), 'create 77\n');
    assert.equal(pulls()[0].draft, true);
  });
});

epicDispatchTest('aggregate epic PR shell keeps an unbound epic PR draft without architecture evidence', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_SCRIPTS: undefined });
    assert.notEqual(result.status, 0);
    assert.equal(log(), 'create 77\n');
    assert.equal(pulls()[0].draft, true);
    const held = ready(undefined, { AGGREGATE_VERDICT_HELD: '1' });
    assert.notEqual(held.status, 0);
    assert.match(held.stderr, /current phase code and architecture review evidence/);
    assert.equal(log(), 'create 77\n');
    assert.equal(pulls()[0].draft, true);
  });
});

epicDispatchTest('aggregate epic PR shell refuses an unbound ready for a stale head', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready('e'.repeat(40));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /current aggregate head/);
    assert.equal(log(), 'create 77\n');
    assert.equal(pulls()[0].draft, true);
  });
});

epicDispatchTest('aggregate epic PR shell refuses an unbound ready for a protected phase', () => {
  withUnboundEpic(({ f, ready, log }) => {
    const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
    createRunController().beginEpic(bindEpic({ graphDir: f.graphDir, phase: 1 }));
    const result = ready();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /binding|owner/i);
    assert.equal(log(), '');
  }, { create: false });
});

epicDispatchTest('aggregate epic PR shell returns an unbound epic PR to draft when the head moves during readiness', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_MOVE_ON_READY: '1' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /returned to draft/);
    assert.equal(log(), 'create 77\nready 77\nundo 77\n');
    assert.equal(pulls()[0].draft, true);
  });
});

const checkRows = (...rows) => JSON.stringify(rows.map(([name, state, bucket]) => ({ name, state, bucket })));

function assertEpicKeptDraft({ result, log, pulls }, pattern) {
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, pattern);
  assert.equal(log(), 'create 77\n');
  assert.equal(pulls()[0].draft, true);
}

epicDispatchTest('aggregate epic PR shell keeps an epic PR draft while a check fails', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS: checkRows(['ci', 'FAILURE', 'fail']), AGGREGATE_CHECKS_EXIT: '1' });
    assertEpicKeptDraft({ result, log, pulls }, /1 failing check/);
  });
});

epicDispatchTest('aggregate epic PR shell keeps an epic PR draft while a check is running', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS: checkRows(['ci', 'IN_PROGRESS', 'pending']), AGGREGATE_CHECKS_EXIT: '8' });
    assertEpicKeptDraft({ result, log, pulls }, /still running/);
  });
});

epicDispatchTest('aggregate epic PR shell keeps an epic PR draft after a cancelled run', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS: checkRows(['ci', 'CANCELLED', 'cancel']), AGGREGATE_CHECKS_EXIT: '1' });
    assertEpicKeptDraft({ result, log, pulls }, /cancelled/);
  });
});

epicDispatchTest('aggregate epic PR shell keeps an epic PR draft when the checks cannot be read', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS_FAIL: '1' });
    assertEpicKeptDraft({ result, log, pulls }, /cannot be read/);
    assert.match(result.stderr, /HTTP 502/);
  });
});

epicDispatchTest('aggregate epic PR shell holds an epic PR with no checks reported', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS: '[]' });
    assertEpicKeptDraft({ result, log, pulls }, /no CI checks were reported/);
  });
});

epicDispatchTest('aggregate epic PR shell readies an epic PR with no checks when the project allows it', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS: '[]' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '77');
    assert.equal(log(), 'create 77\nready 77\n');
    assert.equal(pulls()[0].draft, false);
  }, { fixture: { config: { pipeline: { merge_without_ci: true } } } });
});

epicDispatchTest('aggregate epic PR shell readies an epic PR whose checks are green or skipped', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS: checkRows(['ci', 'SUCCESS', 'pass'], ['docs', 'SKIPPED', 'skipping']) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(log(), 'create 77\nready 77\n');
    assert.equal(pulls()[0].draft, false);
  });
});

epicDispatchTest('aggregate epic PR shell does not count a pdf-review check', () => {
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, {
      AGGREGATE_CHECKS: checkRows(['ci', 'SUCCESS', 'pass'], ['pdf-review', 'FAILURE', 'fail']), AGGREGATE_CHECKS_EXIT: '1',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(log(), 'create 77\nready 77\n');
    assert.equal(pulls()[0].draft, false);
  });
  withUnboundEpic(({ ready, log, pulls }) => {
    const result = ready(undefined, { AGGREGATE_CHECKS: checkRows(['pdf-review', 'FAILURE', 'fail']), AGGREGATE_CHECKS_EXIT: '1' });
    assertEpicKeptDraft({ result, log, pulls }, /no CI checks were reported/);
  });
});

const pdfEnv = (f, states) => ({ AGGREGATE_PDF_STATES: states, AGGREGATE_PDF_COUNTER: f.effects + '.pdf-count' });
const pdfReads = f => fs.existsSync(f.effects + '.reads') ? fs.readFileSync(f.effects + '.reads', 'utf8') : '';

for (const state of ['owed', 'human', 'unknown', 'unavailable_runtime']) {
  epicDispatchTest(`aggregate epic PR shell keeps an unbound epic PR draft while the pdf-review is ${state}`, () => {
    withUnboundEpic(({ f, ready, log, pulls }) => {
      const result = ready(undefined, pdfEnv(f, state));
      assertEpicKeptDraft({ result, log, pulls }, new RegExp(`pdf-review of the epic pull request is ${state} \\(pdf_review_${state}\\)`));
    });
  });
}

for (const state of ['not_applicable', 'done']) {
  epicDispatchTest(`aggregate epic PR shell readies an unbound epic PR whose pdf-review is ${state}`, () => {
    withUnboundEpic(({ f, ready, log, pulls }) => {
      const result = ready(undefined, pdfEnv(f, state));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(log(), 'create 77\nready 77\n');
      assert.equal(pulls()[0].draft, false);
    });
  });
}

epicDispatchTest('aggregate epic PR shell reads no pull request for the pdf-review when the repository has no connection file', () => {
  withUnboundEpic(({ f, ready, log, pulls }) => {
    const result = ready();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(log(), 'create 77\nready 77\n');
    assert.equal(pulls()[0].draft, false);
    assert.equal(pdfReads(f), '');
  });
});

epicDispatchTest('aggregate epic PR shell asks the real pdf-review state once a connection file exists', () => {
  withUnboundEpic(({ f, ready, log, pulls }) => {
    fs.mkdirSync(path.join(f.root, '.revmux'));
    fs.writeFileSync(path.join(f.root, '.revmux', 'pdf-review.json'), '{}');
    fs.appendFileSync(path.join(f.root, '.git', 'info', 'exclude'), '\n.revmux/\n');
    const held = ready();
    assert.notEqual(held.status, 0);
    assert.match(held.stderr, /pdf-review of the epic pull request is human \(pdf_review_(revmux_missing|branch_not_at_head)\)/);
    assert.match(pdfReads(f), /^view 77\n/);
    assert.equal(log(), 'create 77\n');
    assert.equal(pulls()[0].draft, true);
    const model = JSON.parse(fs.readFileSync(f.env.AGGREGATE_MODEL, 'utf8'));
    writeJson(f.env.AGGREGATE_MODEL, { ...model, comments: { 77: [{ body: '<!-- pdf-review:result -->\nPartial review — 1 of 4 sections.' }] } });
    const partial = ready();
    assert.notEqual(partial.status, 0);
    assert.match(partial.stderr, /pdf-review of the epic pull request is human \(pdf_review_degraded\)/);
    assert.equal(pulls()[0].draft, true);
    writeJson(f.env.AGGREGATE_MODEL, { ...model, comments: { 77: [{ body: '<!-- pdf-review:result -->\nNo blocking findings.' }] } });
    const done = ready();
    assert.equal(done.status, 0, done.stderr);
    assert.equal(log(), 'create 77\nready 77\n');
    assert.equal(pulls()[0].draft, false);
  });
});

epicDispatchTest('aggregate epic PR shell keeps a bound epic PR draft while the pdf-review is owed, and readies it once it is done', () => {
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-bound-pdf-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const f = aggregateFixture(area, true);
    const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
    const { binding } = createRunController().beginEpic(bindEpic({ graphDir: f.graphDir, phase: 1 }));
    const flags = ['--graph', f.graphDir, '--phase', '1', '--binding', binding.lease_id, '--repo', f.repo];
    const run = (args, env) => spawnSync('bash', [path.join(scripts, 'epic-branch.sh'), ...args], { cwd: f.root, encoding: 'utf8',
      timeout: 60000, env: { ...f.env, ...env, SHIPYARD_EPIC_BINDING: JSON.stringify(binding) } });
    const log = () => fs.existsSync(f.effects) ? fs.readFileSync(f.effects, 'utf8') : '';
    const draft = () => JSON.parse(fs.readFileSync(f.env.AGGREGATE_MODEL, 'utf8')).pulls[0].draft;
    const opened = run(['pr', f.epicA, 'main', ...flags], { AGGREGATE_SCRIPTS: undefined });
    assert.equal(opened.status, 0, opened.stderr);
    const ready = env => run(['ready', f.epicA, '--pr', '77', '--head', f.head, ...flags], env);
    const first = ready(pdfEnv(f, 'owed'));
    assert.notEqual(first.status, 0);
    assert.match(first.stderr, /pdf-review of the epic pull request is owed \(pdf_review_owed\)/);
    assert.equal(log(), 'create 77\n');
    assert.equal(draft(), true);
    fs.rmSync(f.effects + '.pdf-count', { force: true });
    const second = ready(pdfEnv(f, 'not_applicable,owed'));
    assert.notEqual(second.status, 0, second.stderr);
    assert.match(second.stderr, /pdf-review of the epic pull request is owed \(pdf_review_owed\)/);
    assert.equal(Number(fs.readFileSync(f.effects + '.pdf-count', 'utf8')), 2);
    assert.equal(log(), 'create 77\n');
    assert.equal(draft(), true);
    fs.rmSync(f.effects + '.pdf-count', { force: true });
    const done = ready(pdfEnv(f, 'done'));
    assert.equal(done.status, 0, done.stderr);
    assert.equal(log(), 'create 77\nready 77\n');
    assert.equal(draft(), false);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(area);
  }
});

test('aggregate readiness consults the pdf-review term on every path that reaches the review check', () => {
  const source = fs.readFileSync(path.join(scripts, 'deliver-dispatch.cjs'), 'utf8');
  const term = source.slice(source.indexOf('function aggregatePdfReview('), source.indexOf('function aggregateReview('));
  const review = source.slice(source.indexOf('function aggregateReview('), source.indexOf('function aggregateReadyIntent('));
  assert.match(term, /\(ctx\.options\.pdfReviewOwed \|\| reviews\.pdfReviewOwed\)\(/);
  assert.equal((review.match(/aggregatePdfReview\(/g) || []).length, 2);
  assert.equal((source.match(/(?<!function )aggregateReview\(ctx, /g) || []).length, 3);
});

async function waitForEffect(predicate, duration = 60000) {
  const until = Date.now() + duration;
  do {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < until);
  assert.fail('timed out waiting for fixture remote effect');
}

for (const tracked of [true, false]) {
  epicDispatchTest(`aggregate epic PR shell races and recovers create and ready on a ${tracked ? 'tracked' : 'ignored'} graph`, async () => {
    const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aggregate-recovery-')));
    const originalUserInfo = os.userInfo;
    os.userInfo = () => ({ homedir: area });
    try {
      const f = aggregateFixture(area, tracked);
      const model = JSON.parse(fs.readFileSync(f.env.AGGREGATE_MODEL, 'utf8'));
      model.pulls.push({ number: 8, state: 'open', draft: true, title: 'Fork contribution', body: '',
        head: { ref: f.epicA, sha: f.head, repo: { full_name: 'fork/demo' } },
        base: { ref: 'main', sha: model.refs.main, repo: { full_name: f.repo } } });
      model.pulls.push({ number: 9, state: 'closed', draft: false, title: 'An earlier landing', body: '',
        merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: model.refs.main,
        head: { ref: f.epicA, sha: 'e'.repeat(40), repo: { full_name: f.repo } },
        base: { ref: 'main', sha: model.refs.main, repo: { full_name: f.repo } } });
      writeJson(f.env.AGGREGATE_MODEL, model);
      const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
      const { createGraphRunStore, epicKey } = require(path.join(scripts, 'run-store.cjs'));
      const scopeA = bindEpic({ graphDir: f.graphDir, phase: 1 });
      const controller = createRunController();
      let a = controller.beginEpic(scopeA).binding;
      const b = controller.beginEpic(bindEpic({ graphDir: f.graphDir, phase: 2 })).binding;
      const release = path.join(area, 'release');
      const log = () => fs.existsSync(f.effects) ? fs.readFileSync(f.effects, 'utf8').trim().split('\n') : [];
      const flags = (binding, graphDir = f.graphDir) =>
        ['--graph', graphDir, '--phase', String(binding.phase), '--binding', binding.lease_id, '--repo', f.repo];
      const launchEnv = (binding, options = {}) => ({ ...f.env, ...options, SHIPYARD_EPIC_BINDING: JSON.stringify(binding) });
      const shell = path.join(scripts, 'epic-branch.sh');
      const run = (binding, args, extraEnv) => spawnSync('bash', [shell, ...args], {
        cwd: f.root, env: launchEnv(binding, extraEnv), encoding: 'utf8', timeout: 60000,
      });
      const recover = binding => spawnSync(process.execPath, [path.join(scripts, 'deliver-dispatch.cjs'), 'aggregate-pr', 'reconcile',
        '--graph-dir', f.graphDir, '--phase', String(binding.phase), '--binding', binding.lease_id, '--repo', f.repo], {
        cwd: f.root, env: launchEnv(binding), encoding: 'utf8', timeout: 60000,
      });
      const noDiff = run(a, ['pr', f.epicA, 'main', ...flags(a)], { AGGREGATE_NO_DIFF: 'true' });
      assert.equal(noDiff.status, 0, noDiff.stderr);
      assert.equal(noDiff.stdout, '');
      assert.deepEqual(log(), []);
      const successor = () => {
        createGraphRunStore(f.graphDir).transact(state => {
          const owner = state.epics[epicKey(a)].owner;
          owner.expires_at = Date.now() - 1;
          owner.acquired_at = owner.heartbeat_at = owner.expires_at - 1;
        });
        return createRunController({ reconcileEpic: ({ owner }) => ({
          owner_quiescent: true, local_effects_accounted: true, lease_id: owner.lease_id, epoch: owner.epoch,
          evidence: { fixture: 'the coordinator stopped the original shell' },
        }) }).beginEpic(scopeA).binding;
      };
      for (const kind of ['create', 'ready']) {
        const args = binding => kind === 'create' ? ['pr', f.epicA, 'main', ...flags(binding)]
          : ['ready', f.epicA, '--pr', '77', '--head', f.head, ...flags(binding)];
        const old = a;
        const interrupt = tracked;
        const child = require('node:child_process').spawn('bash', [shell, ...args(a)], { cwd: f.root,
          env: launchEnv(a, { AGGREGATE_BARRIER: kind, AGGREGATE_RELEASE: release,
            ...(!interrupt ? { AGGREGATE_LOST: kind } : {}) }), stdio: ['ignore', 'pipe', 'pipe'] });
        const exit = new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', (code, signal) => resolve({ code, signal }));
        });
        await waitForEffect(() => log().includes(kind + ' 77'));
        assert.notEqual(run(a, args(a)).status, 0);
        if (interrupt) {
          child.kill('SIGKILL');
          assert.equal((await exit).signal, 'SIGKILL');
          a = successor();
          const held = recover(a);
          assert.notEqual(held.status, 0);
          assert.match(held.stderr, /descendant|runner/);
        }
        fs.writeFileSync(release, '');
        if (!interrupt) {
          const { code } = await exit;
          if (kind === 'ready') assert.equal(code, 0);
          else assert.notEqual(code, 0);
          a = successor();
        }
        const { effectProcessPresent } = require(path.join(scripts, 'run-controller.cjs'));
        const pending = controller.readEpic(scopeA).checkpoint.intents;
        const local = Object.values(pending).find(entry => entry.operation.action === 'aggregate-' + kind);
        const store = require(path.join(scripts, 'run-store.cjs')).createRepositoryEffectStore().read();
        const shared = store.intents[require(path.join(scripts, 'run-store.cjs')).intentKey(a, local.intent_id)];
        if (shared.runner?.group) await waitForEffect(() => !effectProcessPresent(-shared.runner.group));
        const recovered = recover(a);
        assert.equal(recovered.status, 0, recovered.stderr);
        assert.equal(JSON.parse(recovered.stdout).pr, 77);
        assert.equal(JSON.parse(recovered.stdout).draft, kind === 'create');
        const repeated = run(a, args(a));
        assert.equal(repeated.status, 0, repeated.stderr);
        assert.equal(repeated.stdout.trim(), '77');
        assert.notEqual(run(old, args(old)).status, 0);
        fs.unlinkSync(release);
      }
      const wrongGraph = path.join(area, 'wrong');
      const alias = path.join(area, 'alias');
      fs.mkdirSync(wrongGraph);
      fs.copyFileSync(path.join(f.graphDir, 'tickets.json'), path.join(wrongGraph, 'tickets.json'));
      fs.symlinkSync(wrongGraph, alias);
      for (const args of [
        ['pr', f.epicA, 'wrong-base', ...flags(a)],
        ['pr', f.epicA, 'main', ...flags(a, alias)],
        ['pr', f.epicB, 'main', ...flags(a)],
        ['ready', f.epicA, '--pr', '77', '--head', f.headB, ...flags(a)],
        ['ready', f.epicA, '--pr', '99', '--head', f.head, ...flags(a)],
        ['pr', f.epicA, 'main', ...flags(a).map(flag => flag === f.repo ? 'other/repo' : flag)],
      ]) assert.notEqual(run(a, args).status, 0);
      assert.notEqual(run(b, ['pr', f.epicA, 'main', ...flags(b)]).status, 0);
      const second = run(b, ['pr', f.epicB, 'main', ...flags(b)]);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout.trim(), '78');
      assert.deepEqual(log(), ['create 77', 'ready 77', 'create 78']);
    } finally {
      os.userInfo = originalUserInfo;
      cleanup(area);
    }
  });
}

epicDispatchTest('publish subprocess death after remote creation leaves its exact draft for the successor', async () => {
  const f = shipyardFixture();
  const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-subprocess-')));
  const originalUserInfo = os.userInfo;
  os.userInfo = () => ({ homedir: area });
  try {
    const p = publishFixtureClaim(f, area, 'none');
    const checkout = p.fixture.worktree;
    const base = 'epic/demo';
    const baseOid = git(checkout, 'rev-parse', 'refs/remotes/origin/' + base);
    const parentHead = git(checkout, 'rev-parse', p.fixture.preparedHead);
    const repo = 'acme/demo';
    const model = path.join(area, 'remote.json');
    const effects = path.join(area, 'submit.log');
    const release = path.join(area, 'release');
    const refs = { [base]: baseOid };
    const parent = { number: 30, state: 'closed', draft: false, title: 'Parent', body: 'Ticket: T-01-02',
      merged: true, merge_commit_sha: baseOid, html_url: 'https://github.com/acme/demo/pull/30',
      head: { ref: 'ticket/T-01-02-parent', sha: parentHead, repo: { full_name: repo } },
      base: { ref: base, sha: baseOid, repo: { full_name: repo } } };
    writeJson(model, { repo, refs, pulls: [parent], labels: [] });
    const preload = path.join(area, 'publish-preload.cjs');
    fs.writeFileSync(preload, `
      const path = require('node:path');
      const cp = require('node:child_process');
      require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(area)} });
      const script = path.basename(process.argv[1] || '');
      if (['scope-gate.cjs', 'comment-policy.cjs', 'publish-gate.cjs', 'install-shipyard-git-hook.cjs'].includes(script)) process.exit(0);
      if (script === 'reviewers.cjs') process.exit(9);
      if (script === 'base-merge.cjs') {
        if (script === 'base-merge.cjs' && process.argv.includes('--publish-capabilities')) {
          process.stdout.write(JSON.stringify({ stages: ['pre-pr-merge', 'pre-pr-reconcile'] }));
          process.exit(0);
        }
        const value = name => process.argv[process.argv.indexOf(name) + 1];
        const graph = value('--graph');
        const binding = JSON.parse(process.env.SHIPYARD_EPIC_BINDING);
        const controller = require(${JSON.stringify(path.join(scripts, 'run-controller.cjs'))}).createRunController();
        const owner = controller.attachEpic(graph, binding, { publication: true });
        if (script === 'base-merge.cjs') {
          const id = value('--publish-intent');
          const input = { stage: value('--stage'), base: value('--base'), ticket: process.argv[2], worktree: value('--worktree') };
          const receipt = controller.readPublishRepair(owner, id, input);
          if (input.stage === 'pre-pr-merge') {
            cp.execFileSync('git', ['merge', '--no-edit', receipt.base_oid], { cwd: input.worktree });
            require('node:fs').appendFileSync(process.env.T5512_EFFECTS, 'repair\\n');
          }
          const head = cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: input.worktree, encoding: 'utf8' }).trim();
          controller.recordPublishRepair(owner, id, input, { disposition: 'applied', head, base: receipt.base_oid });
        }
        process.exit(0);
      }
    `);
    const bin = path.join(area, 'bin');
    fs.mkdirSync(bin);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const remote = `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process'), path = require('node:path');
const args = process.argv.slice(2), model = process.env.T5512_MODEL;
const data = JSON.parse(fs.readFileSync(model, 'utf8'));
const reply = value => process.stdout.write(JSON.stringify(value));
const flag = name => args[args.indexOf(name) + 1];
const save = operation => {
  fs.writeFileSync(model + '.temp', JSON.stringify(data));
  fs.renameSync(model + '.temp', model);
  fs.appendFileSync(process.env.T5512_EFFECTS, operation + '\\n');
};
if (path.basename(process.argv[1]) === 'git') {
  if (args.includes('ls-remote')) {
    const ref = args.at(-1), oid = data.refs[ref.slice(11)];
    if (oid) process.stdout.write(oid + '\\t' + ref + '\\n');
  } else if (args[0] === 'push') {
    const [oid, ref] = args.at(-1).split(':');
    data.refs[ref.slice(11)] = oid;
    cp.execFileSync(${JSON.stringify(realGit)}, ['update-ref', 'refs/remotes/origin/' + ref.slice(11), oid]);
    save('push');
  } else process.exit(cp.spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' }).status);
} else {
  const endpoint = args.find(arg => arg.startsWith('repos/'));
  if (args[0] === 'label') {
    data.labels.push({ name: args[2] });
    save('label');
  } else if (args[0] === 'api' && endpoint === 'repos/' + data.repo + '/labels') reply([data.labels]);
  else if (args[0] === 'api' && endpoint === 'repos/' + data.repo + '/pulls') reply(data.pulls);
  else if (args[0] === 'api' && endpoint?.includes('/pulls/')) reply(data.pulls.find(row => endpoint.endsWith('/' + row.number)));
  else if (args[0] === 'pr' && args[1] === 'create') {
    if (flag('--repo') !== data.repo) process.exit(4);
    const ref = name => ({ ref: name, sha: data.refs[name], repo: { full_name: data.repo } });
    data.pulls.push({ number: 77, state: 'open', draft: true, title: flag('--title'), html_url: 'https://github.com/' + data.repo + '/pull/77',
      body: fs.readFileSync(flag('--body-file'), 'utf8'), head: ref(flag('--head')), base: ref(flag('--base')) });
    save('create');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 1500 && !fs.existsSync(process.env.T5512_RELEASE); i++) Atomics.wait(wait, 0, 0, 20);
  } else process.exit(4);
}
`;
    for (const name of ['git', 'gh']) fs.writeFileSync(path.join(bin, name), remote, { mode: 0o755 });
    const launcher = `require(${JSON.stringify(path.join(scripts, 'deliver-dispatch.cjs'))})
      .main(process.argv.slice(2), process.stdout, { stateDir: process.argv[1] }).catch(error => {
        console.error(error.message); process.exitCode = 1;
      });`;
    const parameters = (argv, reference) => ({
      args: ['-e', launcher, p.fixture.stateDir, ...argv],
      opts: { cwd: checkout, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
        T5512_MODEL: model, T5512_EFFECTS: effects, T5512_RELEASE: release, SHIPYARD_EPIC_BINDING: JSON.stringify(reference),
      } },
    });
    const readEffects = () => fs.existsSync(effects) ? fs.readFileSync(effects, 'utf8').trim().split('\n') : [];
    const publish = ['publish', ...p.fixture.publishArgs];
    const reconcile = ['publish-reconcile', f.id, '--claim', p.fixture.claim, '--graph-dir', p.graphDir];
    const old = p.binding;
    const input = parameters(publish, old);
    const child = require('node:child_process').spawn(process.execPath, input.args, {
      ...input.opts, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (_code, signal) => resolve(signal));
    });
    await waitForEffect(() => {
      if (child.exitCode !== null) assert.fail(stderr || `publication exited ${child.exitCode}`);
      return readEffects().includes('create');
    }, 20000);
    const ledgerFile = path.join(p.graphDir, 'pr-ledger.json');
    assert.equal(fs.existsSync(ledgerFile), false);
    child.kill('SIGKILL');
    assert.equal(await exit, 'SIGKILL');
    p.takeover();
    const call = (argv, reference = p.binding) => {
      const current = parameters(argv, reference);
      return spawnSync(process.execPath, current.args, { ...current.opts, encoding: 'utf8', timeout: 15000 });
    };
    const held = call(reconcile);
    assert.notEqual(held.status, 0);
    assert.match(held.stderr, /descendant|runner/);
    fs.writeFileSync(release, '');
    const controller = p.controller;
    const current = controller.attachEpic(p.graphDir, p.binding, { publication: true });
    const group = controller.readEffect(current, p.intent).claim.runner.group;
    const { effectProcessPresent } = require(path.join(scripts, 'run-controller.cjs'));
    await waitForEffect(() => !effectProcessPresent(-group));
    assert.notEqual(call(publish, old).status, 0);
    const recovered = call(reconcile);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(JSON.parse(recovered.stdout).pr, 77);
    const published = call(publish);
    assert.equal(published.status, 0, published.stderr);
    assert.equal(JSON.parse(published.stdout).pr, 77);
    assert.deepEqual(readEffects(), ['repair', 'label', 'push', 'create']);
    const exact = JSON.parse(fs.readFileSync(ledgerFile)).entries[f.id];
    assert.deepEqual([exact.number, exact.head, exact.repo], [77, p.branch, repo]);
  } finally {
    os.userInfo = originalUserInfo;
    cleanup(f.root, area);
  }
});

const SQUASHED_REPO = 'acme/demo';
const SQUASHED_EPIC = 'epic/demo';
const SQUASHED_BRANCH = 'ticket/T-01-01-demo';
const SQUASHED_PARENT_BRANCH = 'ticket/T-01-02-parent';

function thingSource({ shared = 'seed', third = 'seed', last = 'seed' } = {}) {
  return [`const shared = '${shared}';`, 'const first = 1;', 'const second = 2;', `const third = '${third}';`,
    'const fourth = 4;', 'const fifth = 5;', 'const sixth = 6;', `const last = '${last}';`,
    'module.exports = { shared, first, second, third, fourth, fifth, sixth, last };', ''].join('\n');
}

function squashedParentBins(area, { origin, model, effects }) {
  const bin = path.join(area, 'bin');
  fs.mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
const args = process.argv.slice(2);
const op = args.find(arg => ['push', 'fetch', 'ls-remote'].includes(arg));
if (op) for (let i = args.indexOf(op) + 1; i < args.length; i++) if (args[i] === 'origin') args[i] = ${JSON.stringify(origin)};
if (process.env.SQUASHED_OLD_GIT && args.some(arg => arg.startsWith('--merge-base='))) process.exit(129);
const result = cp.spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
if (args.includes('merge') && (args.includes('--no-edit') || args.includes('--ff-only'))) {
  fs.appendFileSync(${JSON.stringify(effects)}, 'merge\\n');
}
if (op === 'push' && result.status === 0) {
  const [head, ref] = args.at(-1).split(':');
  cp.spawnSync(${JSON.stringify(realGit)}, ['update-ref', 'refs/remotes/origin/' + ref.slice(11), head], { stdio: 'inherit' });
  fs.appendFileSync(${JSON.stringify(effects)}, 'push\\n');
  if (process.env.SQUASHED_LOST === 'push') process.exit(65);
}
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
const args = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(${JSON.stringify(model)}, 'utf8'));
const reply = value => process.stdout.write(JSON.stringify(value));
const flag = name => args[args.indexOf(name) + 1];
const git = (...rest) => cp.execFileSync(${JSON.stringify(realGit)}, ['-C', ${JSON.stringify(origin)}, ...rest], { encoding: 'utf8' }).trim();
const record = effect => {
  fs.writeFileSync(${JSON.stringify(model)}, JSON.stringify(data));
  fs.appendFileSync(${JSON.stringify(effects)}, effect + '\\n');
  if (process.env.SQUASHED_LOST === effect) process.exit(65);
};
const endpoint = args.find(arg => arg.startsWith('repos/${SQUASHED_REPO}/'))?.slice('repos/${SQUASHED_REPO}/'.length);
if (args[0] === 'label') {
  data.labels.push({ name: args[2] });
  record('label');
} else if (args[0] === 'pr' && args[1] === 'create') {
  const ref = name => ({ ref: name, sha: git('rev-parse', 'refs/heads/' + name), repo: { full_name: '${SQUASHED_REPO}' } });
  data.pulls.push({ number: 77, state: 'open', draft: true, title: flag('--title'), html_url: 'https://github.com/${SQUASHED_REPO}/pull/77',
    body: fs.readFileSync(flag('--body-file'), 'utf8'), head: ref(flag('--head')), base: ref(flag('--base')) });
  record('create');
  process.stdout.write('https://github.com/${SQUASHED_REPO}/pull/77\\n');
} else if (endpoint === 'pulls') reply(args.includes('--slurp') ? [data.pulls] : data.pulls);
else if (endpoint === 'labels') reply([data.labels]);
else if (endpoint?.startsWith('pulls/')) {
  if (process.env.SQUASHED_UNREADABLE === endpoint) process.exit(1);
  reply(data.pulls.find(row => endpoint === 'pulls/' + row.number));
} else if (endpoint?.startsWith('compare/')) {
  const [from, to] = endpoint.slice('compare/'.length).split('...');
  try { git('cat-file', '-e', from + '^{commit}'); } catch {
    process.stderr.write('gh: Not Found (HTTP 404)');
    process.exit(1);
  }
  const base = git('merge-base', from, to);
  reply({ status: from === to ? 'identical' : base === from ? 'ahead' : 'diverged', merge_base_commit: { sha: base } });
} else process.exit(8);
`, { mode: 0o755 });
  return bin;
}

function squashedParentFixture(area, { claim = true, parentLater = false, parentMoved = false, epicLater = false,
  childOutside = false, childMergedEpic = false, parentPr = {}, childSource = { shared: 'child', last: 'parent' },
  epicSource = { shared: 'epic', last: 'parent' }, sealedBase = SQUASHED_PARENT_BRANCH, boardBranch = SQUASHED_PARENT_BRANCH,
  shallow = false, epicReverts = false, sealOwnCommit = false, auditNote = false } = {}) {
  const child = 'T-01-01', parent = 'T-01-02';
  const origin = path.join(area, 'origin.git'), root = path.join(area, 'project'), writer = path.join(area, 'writer');
  const worktree = path.join(area, 'ticket'), stateDir = path.join(area, 'dispatch');
  git(area, 'init', '--bare', '-q', origin);
  initRepo(root);
  writeShipyardManifest(root);
  const graphDir = path.join(root, '.planning', 'graph');
  const plan = '.planning/phases/01-demo/01-01-PLAN.md';
  fs.mkdirSync(path.dirname(path.join(root, plan)), { recursive: true });
  fs.writeFileSync(path.join(root, plan), PLAN_TEXT);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'thing.js'), thingSource());
  const declared = {
    [child]: ticketRow({ title: 'Demo ticket', branch: SQUASHED_BRANCH, epic: SQUASHED_EPIC, pr_base: SQUASHED_PARENT_BRANCH,
      primary_parent: parent, depends_on: [parent] }),
    [parent]: ticketRow({ title: 'Parent ticket', branch: SQUASHED_PARENT_BRANCH, epic: SQUASHED_EPIC, pr_base: SQUASHED_EPIC,
      files: ['src/thing.js', 'src/parent.js'] }),
  };
  writeJson(path.join(graphDir, 'tickets.json'), { tickets: declared });
  writeJson(path.join(root, '.planning/config.json'), { delivery_pipeline: { verification_commands: {
    default: [{ argv: ['node', '-e', '1'], profile: 'host' }] } } });
  commitAll(root, 'seed');
  const seed = git(root, 'rev-parse', 'HEAD');
  git(root, 'remote', 'add', 'origin', `https://github.com/${SQUASHED_REPO}.git`);
  git(area, 'clone', '-q', root, writer);
  git(writer, 'config', 'user.name', 'Parent Writer');
  git(writer, 'config', 'user.email', 'parent@example.test');
  git(writer, 'config', 'commit.gpgsign', 'false');
  const write = (checkout, file, content, message) => {
    fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    fs.writeFileSync(path.join(checkout, file), content);
    git(checkout, 'add', file);
    git(checkout, 'commit', '-qm', message);
    return git(checkout, 'rev-parse', 'HEAD');
  };
  git(writer, 'checkout', '-qb', SQUASHED_PARENT_BRANCH);
  write(writer, 'src/parent.js', 'module.exports = 1;\n', 'parent module');
  if (boardBranch !== SQUASHED_PARENT_BRANCH) git(writer, 'branch', boardBranch);
  const cut = write(writer, 'src/thing.js', thingSource({ shared: 'parent', last: 'parent' }), 'parent change');
  const takeParent = () => git(root, 'fetch', '-q', writer, `+${SQUASHED_PARENT_BRANCH}:${SQUASHED_PARENT_BRANCH}`);
  takeParent();
  git(root, 'worktree', 'add', '-qb', SQUASHED_BRANCH, worktree, SQUASHED_PARENT_BRANCH);
  if (childOutside) write(worktree, 'src/outside.js', 'module.exports = 2;\n', 'file outside the ticket');
  if (auditNote) write(worktree, 'docs/audits/note.md', 'child note\n', 'audit note outside files_modified');
  let initial = write(worktree, 'src/thing.js', thingSource(childSource), 'ticket change');
  let newerEpic = null;
  if (childMergedEpic) {
    git(writer, 'checkout', '-qb', 'newer', git(writer, 'commit-tree', `${cut}^{tree}`, '-p', seed, '-m', 'parent squash'));
    newerEpic = write(writer, 'src/thing.js', thingSource({ shared: 'parent', third: 'epic', last: 'parent' }), 'newer epic change');
    git(root, 'fetch', '-q', writer, 'newer');
    assert.notEqual(spawnSync('git', ['-C', worktree, 'merge', '--no-edit', newerEpic]).status, 0);
    initial = write(worktree, 'src/thing.js', thingSource({ shared: 'child', third: 'epic', last: 'parent' }), 'merge the newer epic');
    git(writer, 'checkout', '-q', SQUASHED_PARENT_BRANCH);
  }
  const later =() => write(writer, 'src/thing.js', thingSource({ shared: 'parent', third: 'later', last: 'parent' }), 'later parent change');
  if (parentMoved) {
    later();
    takeParent();
  }

  const { bindEpic, bindEffectTarget, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
  const runStore = require(path.join(scripts, 'run-store.cjs'));
  const { createDispatchBoundary, createDurableRecorder } = require(path.join(scripts, 'dispatch-boundary.cjs'));
  const roleArtifact = require(path.join(scripts, 'role-artifact.cjs'));
  const recorder = createDurableRecorder(path.join(area, 'receipts'));
  const boundary = createDispatchBoundary({ recorder, adapters: { claude: {
    launch(resolution) {
      const launch_id = 'squashed-parent-launch';
      const verified = { boundary: 'adr-014.dispatch-boundary', status: 'verified', launch_id,
        dispatch_id: resolution.dispatch_id, policy_hash: resolution.policy_hash };
      return { receipt_type: 'adr-014.application', runtime: 'claude', role: 'executor', launch_id,
        dispatch_id: resolution.dispatch_id, policy_hash: resolution.policy_hash, requested_model: resolution.requested_model,
        requested_effort: resolution.requested_effort, applied_model: resolution.model, applied_effort: resolution.effort,
        observed_model: resolution.model, observed_effort: resolution.effort, compliance: 'verified', compliance_proof: verified };
    },
  } } });
  const { receipt } = boundary.dispatch({ runtime: 'claude', role: 'executor', signals: {} }, { ticket: child, worktree });
  if (sealOwnCommit) git(root, 'branch', sealedBase, `${initial}~1`);
  fs.writeFileSync(path.join(worktree, roleArtifact.PR_BODY_NAME), `Ticket: ${child}\n\nPublish the child of a squashed parent.\n`);
  fs.writeFileSync(path.join(worktree, roleArtifact.EVIDENCE_NAME), 'Verification evidence\n');
  const artifact = roleArtifact.seal({ ticket: child, role: 'executor', worktreePath: worktree, base: sealedBase,
    recorder, dispatchId: receipt.dispatch_id, result: { status: 'committed', id: child, summary: 'Complete', blocking_count: 0 } });

  const finalHead = parentLater ? later() : git(writer, 'rev-parse', SQUASHED_PARENT_BRANCH);
  if (parentLater === 'fetched') git(root, 'fetch', '-q', writer, SQUASHED_PARENT_BRANCH);
  const head = parentPr.headSha === 'seed' ? seed : finalHead;
  const landing = newerEpic ? git(writer, 'rev-parse', `${newerEpic}^`)
    : git(writer, 'commit-tree', `${finalHead}^{tree}`, '-p', seed, '-m', 'parent squash');
  git(writer, 'checkout', '-qb', 'landed', newerEpic || landing);
  const tip = auditNote ? write(writer, 'docs/audits/note.md', 'epic note\n', 'later epic audit note')
    : epicLater ? write(writer, 'src/thing.js', thingSource(epicSource), 'later epic change')
    : epicReverts ? write(writer, 'src/thing.js', thingSource(), 'revert the parent lines')
    : newerEpic ? write(writer, 'src/thing.js', thingSource({ shared: 'parent', last: 'parent' }), 'revert the newer epic change')
      : landing;
  git(writer, 'push', '-q', origin, `${seed}:refs/heads/main`, `${tip}:refs/heads/${SQUASHED_EPIC}`, `${finalHead}:refs/pull/30/head`);
  git(root, 'fetch', '-q', origin, `+refs/heads/${SQUASHED_EPIC}:refs/remotes/origin/${SQUASHED_EPIC}`);
  git(root, 'update-ref', `refs/heads/${SQUASHED_EPIC}`, tip);
  git(root, 'branch', '-qD', SQUASHED_PARENT_BRANCH);
  if (shallow) {
    fs.writeFileSync(path.join(root, '.git', 'shallow'), `${finalHead}\n`);
    assert.equal(spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', cut, finalHead]).status, 1);
  }

  const controller = createRunController({ leaseTtlMs: 120000 });
  const claimId = 'successor-' + crypto.randomUUID();
  let binding = null;
  if (claim) {
    const owner = controller.beginEpic(bindEpic({ graphDir, phase: 1 }));
    binding = owner.binding;
    const launch = 'dd-' + crypto.randomUUID();
    const pid = 2147483647;
    const output = path.join(stateDir, launch, 'result.jsonl');
    writeJson(path.join(stateDir, launch, 'record.json'), { dispatch_id: launch, role: 'executor', ticket: child,
      attempt: claimId, pid, graph_dir: graphDir, boundary_store: recorder.storeDir, result: output });
    fs.writeFileSync(output, JSON.stringify({ ...artifact, id: child, status: 'committed', dispatch_id: receipt.dispatch_id,
      boundary_store: recorder.storeDir }) + '\n');
    const handoff = {
      status: 'verified', outcome: 'external', repository: SQUASHED_REPO, epic: SQUASHED_EPIC, intentId: 'original-merge',
      parent: { ticket: parent, number: 30, branch: SQUASHED_PARENT_BRANCH, headOid: head },
      landingOid: landing, target: SQUASHED_EPIC, targetOid: tip, targetRef: 'refs/remotes/origin/' + SQUASHED_EPIC,
      children: { [child]: { status: 'absent' } }, childBases: { [child]: SQUASHED_EPIC },
    };
    const predecessor = controller.reserveEffect(binding, { intentId: claimId, action: 'create',
      target: bindEffectTarget({ worktree, branch: SQUASHED_BRANCH, ticket: child, managedWorktree: worktree }), base: cut });
    assert.equal(controller.linkEffect(binding, claimId).granted, true);
    controller.updateEpic(binding, checkpoint => {
      checkpoint.handoff[parent] = handoff;
      checkpoint.recovery.admission = { attempts: { [claimId]: {
        kind: 'successor', attempt: claimId, status: 'native', epoch: binding.epoch, worktree, repository: 'github:' + SQUASHED_REPO,
        checkout: { root, common: binding.repository, slug: SQUASHED_REPO },
        ticket: child, branch: 'refs/heads/' + SQUASHED_BRANCH, head: cut, dispatch_id: launch, detached_pid: pid,
        dispatched: 'linked', fingerprint: predecessor.claim.fingerprint,
        plan: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, plan))).digest('hex'),
        base: { base: SQUASHED_PARENT_BRANCH, ref: 'refs/remotes/origin/' + SQUASHED_PARENT_BRANCH, oid: cut,
          handoff_digest: null, inherited: {},
          proof: { kind: 'open-parent', ticket: parent, number: 30, branch: SQUASHED_PARENT_BRANCH } },
      } } };
    });
  }
  publishEpicFixture(root, graphDir, declared, {
    [parent]: { status: 'merged', branch: SQUASHED_PARENT_BRANCH, matched_by: 'head', ready: true, base: SQUASHED_EPIC, base_oid: tip,
      pr: 30, pr_branch: boardBranch, head_sha: head, merged_into: SQUASHED_EPIC, merge_sha: landing,
      pr_binding: { number: 30, branch: boardBranch, ticket: parent, repo: SQUASHED_REPO } },
    [child]: { status: 'pending', branch: SQUASHED_BRANCH, matched_by: null, ready: true, base: SQUASHED_EPIC, base_oid: tip },
  }, runStore.createGraphRunStore(graphDir));

  const model = path.join(area, 'remote.json'), effects = path.join(area, 'effects.log');
  const repoRef = (ref, sha) => ({ ref, sha, repo: { full_name: SQUASHED_REPO } });
  writeJson(model, { labels: [], pulls: [{ number: 30, state: 'closed', draft: false, merged: true, merge_commit_sha: landing,
    title: `${parent}: Parent ticket`, body: `Ticket: ${parent}`, html_url: `https://github.com/${SQUASHED_REPO}/pull/30`,
    head: repoRef(boardBranch, head), base: repoRef(SQUASHED_EPIC, landing),
    ...(parentPr.merged === false && { merged: false, merge_commit_sha: null }) }] });
  const bin = squashedParentBins(area, { origin, model, effects });
  const preload = path.join(area, 'preload.cjs');
  fs.writeFileSync(preload, `
    require('node:os').userInfo = () => ({ homedir: ${JSON.stringify(area)} });
    const script = require('node:path').basename(process.argv[1] || '');
    if (['publish-gate.cjs', 'install-shipyard-git-hook.cjs'].includes(script)) process.exit(0);
    if (script === 'reviewers.cjs') process.exit(9);
  `);
  const launcher = `require(${JSON.stringify(path.join(scripts, 'deliver-dispatch.cjs'))})
    .main(process.argv.slice(2), process.stdout, { stateDir: process.argv[1] }).catch(error => {
      console.error(error.message); process.exitCode = 1;
    });`;
  const argv = ['publish', child, '--graph-dir', graphDir, ...(claim ? ['--claim', claimId] : []),
    '--boundary-store', recorder.storeDir, '--dispatch-id', receipt.dispatch_id,
    '--artifact', artifact.artifact_ref, '--artifact-digest', artifact.artifact_digest];
  const intent = claim ? 'publish-' + claimId : 'legacy-publish-' + require(path.join(scripts, 'run-controller.cjs')).digest(child);
  return {
    root, worktree, origin, graphDir, seed, cut, initial, head, landing, tip, argv, child,
    publish(env = {}, args = argv) {
      const ambient = Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG_(COUNT|PARAMETERS|KEY_|VALUE_)/.test(key));
      return spawnSync(process.execPath, ['-e', launcher, stateDir, ...args], { cwd: worktree, encoding: 'utf8', timeout: 90000,
        env: { ...Object.fromEntries(ambient), PATH: bin + path.delimiter + process.env.PATH, NODE_OPTIONS: '--require=' + preload,
          SHIPYARD_EPIC_BINDING: binding ? JSON.stringify(binding) : '', ...env } });
    },
    effects: () => fs.existsSync(effects) ? fs.readFileSync(effects, 'utf8').trim().split('\n') : [],
    pulls: () => JSON.parse(fs.readFileSync(model, 'utf8')).pulls,
    claimed: () => controller.readEffect(binding || bindEpic({ graphDir, phase: 1, membership: [child] }), intent).claim,
  };
}

function squashedParentTest(name, options, body) {
  epicDispatchTest(name, async () => {
    const area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'squashed-parent-')));
    const originalUserInfo = os.userInfo;
    os.userInfo = () => ({ homedir: area });
    try { await body(squashedParentFixture(area, options)); }    finally {
      os.userInfo = originalUserInfo;
      cleanup(area);
    }
  });
}

function assertSquashedPublication(f, result, source) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).pr, 77);
  const published = git(f.worktree, 'rev-parse', 'HEAD');
  assert.deepEqual(git(f.worktree, 'rev-list', '--parents', '-n', '1', published).split(' ').slice(1), [f.initial, f.tip]);
  assert.equal(git(f.worktree, 'show', `${published}:src/thing.js`), source.trim());
  assert.equal(git(f.worktree, 'show', `${published}:src/parent.js`), 'module.exports = 1;');
  assert.equal(git(f.origin, 'rev-parse', `refs/heads/${SQUASHED_BRANCH}`), published);
  const opened = f.pulls().filter(pr => pr.number !== 30);
  assert.deepEqual(opened.map(pr => [pr.draft, pr.base.ref, pr.head.sha]), [[true, SQUASHED_EPIC, published]]);
  assert.deepEqual(f.effects(), ['merge', 'label', 'push', 'create']);
}

function assertNoPublication(f) {
  assert.ok(!f.effects().includes('push') && !f.effects().includes('create'), f.effects().join());
  assert.deepEqual(f.pulls().map(pr => pr.number), [30]);
}

function assertRefusedBeforeClaim(f, result, pattern) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, pattern);
  assert.ok(!f.claimed(), 'nothing may be claimed');
  assert.deepEqual(f.effects(), []);
  assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.initial);
  assertNoPublication(f);
}

function assertConflictLeft(f, result) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /REAL conflict/);
  assert.equal(git(f.worktree, 'rev-parse', 'MERGE_HEAD'), f.tip);
  assert.equal(git(f.worktree, 'diff', '--name-only', '--diff-filter=U'), 'src/thing.js');
  assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.initial);
  assertNoPublication(f);
}

squashedParentTest('squashed-parent: a child that changed its parent line publishes onto the squashed epic', {}, f => {
  assertSquashedPublication(f, f.publish(), thingSource({ shared: 'child', last: 'parent' }));
});

for (const parentLater of [true, 'fetched']) {
  squashedParentTest(`squashed-parent: claim publication keeps a later parent commit, ${parentLater === true ? 'read by compare' : 'held locally'}`,
    { parentLater }, f => {
      const present = spawnSync('git', ['-C', f.root, 'cat-file', '-e', f.head]).status === 0;
      assert.equal(present, parentLater === 'fetched');
      assert.notEqual(f.head, f.cut);
      assertSquashedPublication(f, f.publish(), thingSource({ shared: 'child', third: 'later', last: 'parent' }));
    });
}

squashedParentTest('squashed-parent: no-claim publication reapplies the child changes on the squashed epic', { claim: false }, f => {
  assertSquashedPublication(f, f.publish(), thingSource({ shared: 'child', last: 'parent' }));
});

squashedParentTest('squashed-parent: a child that merged a newer epic commit keeps the ordinary merge and a later epic revert',
  { childMergedEpic: true }, f => {
    assertSquashedPublication(f, f.publish(), thingSource({ shared: 'child', last: 'parent' }));
  });

for (const lost of ['push', 'create']) {
  squashedParentTest(`squashed-parent: a publication that lost its ${lost} answer resumes without a second merge push or pull request`,
    {}, f => {
      assert.notEqual(f.publish({ SQUASHED_LOST: lost }).status, 0);
      assertSquashedPublication(f, f.publish(), thingSource({ shared: 'child', last: 'parent' }));
    });
}

squashedParentTest('squashed-parent-refusal: an epic change to the same line after the landing is left for a person',
  { epicLater: true }, f => assertConflictLeft(f, f.publish()));

for (const [label, parentPr] of [['is not merged', { merged: false }], ['head lacks the sealed base', { headSha: 'seed' }]]) {
  squashedParentTest(`squashed-parent-refusal: no claim keeps the ordinary merge when the parent pull request ${label}`,
    { claim: false, parentPr }, f => assertConflictLeft(f, f.publish()));
}

squashedParentTest('squashed-parent-refusal: claim publication holds a prepared base the parent head does not contain',
  { parentPr: { headSha: 'seed' } }, f => assertRefusedBeforeClaim(f, f.publish(), /current base differs from the prepared base/));

squashedParentTest('squashed-parent-refusal: an unreadable parent pull request stops the repair', { claim: false }, f => {
  assertRefusedBeforeClaim(f, f.publish({ SQUASHED_UNREADABLE: 'pulls/30' }), /gh refused/);
});

function assertHeldUnchanged(f, result, pattern) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, pattern);
  assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.initial);
  assert.equal(spawnSync('git', ['-C', f.worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD']).status, 1);
  assertNoPublication(f);
}

for (const claim of [true, false]) {
  const path_ = claim ? 'claim' : 'no-claim';
  squashedParentTest(`squashed-parent-refusal: ${path_} holds an epic revert that the ordinary merge would override`,
    { claim, epicReverts: true }, f => assertHeldUnchanged(f, f.publish(), /ordinary merge would hide that.*src\/thing\.js/));
}

squashedParentTest('squashed-parent-refusal: a sealed conflict in a path the ticket does not own is not taken from the epic',
  { auditNote: true, childSource: { shared: 'parent', third: 'child', last: 'parent' } }, f => assertHeldUnchanged(f, f.publish(), /ordinary merge would hide that.*docs\/audits\/note\.md/));

squashedParentTest('squashed-parent-refusal: an old Git without a chosen merge base falls back to the ordinary merge', {}, f => {
  assertConflictLeft(f, f.publish({ SQUASHED_OLD_GIT: '1' }));
});

squashedParentTest('squashed-parent-refusal: no claim refuses an old epic commit as the sealed base before a claim',
  { claim: false, sealedBase: 'main' }, f => assertRefusedBeforeClaim(f, f.publish(), /differs from the publication base/));

for (const [label, parentPr] of [['is not merged', { merged: false }], ['head lacks the sealed base', { headSha: 'seed' }]]) {
  squashedParentTest(`squashed-parent-refusal: no claim refuses a clean merge when the parent pull request ${label}`,
    { claim: false, parentPr, childSource: { shared: 'parent', third: 'child', last: 'parent' } },
    f => assertRefusedBeforeClaim(f, f.publish(), /not proven part of the merged parent/));
}

squashedParentTest('squashed-parent-refusal: a sealed commit GitHub does not know counts as outside the parent',
  { claim: false, parentLater: true, childOutside: true, sealOwnCommit: true, sealedBase: 'own-commit' },
  f => assertConflictLeft(f, f.publish()));

squashedParentTest('squashed-parent-refusal: no claim refuses a wrong artifact path or boundary store before a claim',
  { claim: false }, f => {
    const swap = (flag, value) => f.argv.map((entry, i) => f.argv[i - 1] === flag ? value : entry);
    assertRefusedBeforeClaim(f, f.publish({}, swap('--artifact', path.join(f.worktree, 'src', 'thing.js'))),
      /does not hold the sealed manifest/);
    const empty = fs.mkdtempSync(path.join(path.dirname(f.root), 'store-'));
    assertRefusedBeforeClaim(f, f.publish({}, swap('--boundary-store', empty)), /does not hold the receipt/);
  });

squashedParentTest('squashed-parent: no claim finds the parent under the branch the board recorded',
  { claim: false, boardBranch: 'ticket/T-01-02-recorded' }, f => {
    assertSquashedPublication(f, f.publish(), thingSource({ shared: 'child', last: 'parent' }));
  });

squashedParentTest('squashed-parent: a shallow clone asks GitHub before it calls the sealed base absent from the parent',
  { claim: false, shallow: true, parentLater: 'fetched' }, f => {
    assertSquashedPublication(f, f.publish(), thingSource({ shared: 'child', third: 'later', last: 'parent' }));
  });

for (const [claim, refusal] of [[false, /sealed base is not an ancestor/], [true, /artifact is not the bound original/]]) {
  squashedParentTest(`squashed-parent-refusal: ${claim ? 'claim' : 'no-claim'} refuses a sealed base outside the ticket head before a claim`,
    { claim, parentMoved: true }, f => assertRefusedBeforeClaim(f, f.publish(), refusal));
}

for (const claim of [true, false]) {
  const path_ = claim ? 'claim' : 'no-claim';
  squashedParentTest(`squashed-parent-refusal: ${path_} refuses another digest and a changed archive before a claim`, { claim }, f => {
    const other = [...f.argv.slice(0, -1), 'a'.repeat(64)];
    assertRefusedBeforeClaim(f, f.publish({}, other),
      claim ? /does not bind this artifact and receipt/ : /sealed manifest has another artifact digest/);
    const { ARTIFACT_ARCHIVE_DIR, PR_BODY_NAME } = require(path.join(scripts, 'role-artifact.cjs'));
    const family = fs.readdirSync(path.join(f.worktree, ARTIFACT_ARCHIVE_DIR));
    assert.equal(family.length, 1);
    const body = path.join(f.worktree, ARTIFACT_ARCHIVE_DIR, family[0], PR_BODY_NAME);
    fs.chmodSync(body, 0o600);
    fs.appendFileSync(body, 'changed\n');
    assertRefusedBeforeClaim(f, f.publish(), /archive/i);
  });

  squashedParentTest(`squashed-parent-refusal: ${path_} refuses a file outside the ticket scope before a claim`,
    { claim, childOutside: true }, f => assertRefusedBeforeClaim(f, f.publish(), /src\/outside\.js/));
}

assert.equal(d37Selected, 2, 'exact dispatch D37 registration');
test('a held red ticket refuses a pr-sentinel launch', async () => {
  const head = 'd'.repeat(40);
  const attempt = async (withRecord) => {
    const fixture = shipyardFixture();
    try {
      const rows = { tickets: { [fixture.id]: ticketRow(), 'T-01-02': ticketRow({ branch: 'ticket/T-01-02-demo' }) } };
      writeJson(path.join(fixture.graphDir, 'tickets.json'), rows);
      writeJson(path.join(fixture.graphDir, 'delivery-state.json'), {
        [fixture.id]: { ready: true, status: 'pr-open', pr: 501, draft: false, head_sha: head, branch: ticketRow().branch,
          base: 'main', checks: { total: 2, failing: 1, pending: 0 } },
        'T-01-02': { ready: true, status: 'pending' },
      });
      if (withRecord) {
        writeJson(path.join(fixture.graphDir, 'ci-causes.json'), { schema: 'shipyard.ci-causes.v1', causes: { '0123456789abcdef': {
          file: 'x.js', error_class: 'e', base: { pr: 9, head },
          tickets: { [fixture.id]: { head, at: '2026-01-01T00:00:00.000Z' } },
          repair: { attempts: 0, tickets: ['T-01-02'] } } } });
      }
      try {
        await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'pr-sentinel'], {
          cwd: fixture.root, stateDir: sharedStateDir,
          spawn() { return { pid: 999999, unref() {}, on() {} }; },
        });
        return null;
      } catch (error) { return error; }
    } finally { cleanup(fixture.root); }
  };
  const held = await attempt(true);
  assert.ok(held, 'a held ticket must refuse');
  assert.equal(held.code, 'NOT_ACTIONABLE');
  const free = await attempt(false);
  assert.ok(!free || free.code !== 'NOT_ACTIONABLE', `without the record: ${free && free.message}`);
});

test('a parked repair releases the hold at launch', async () => {
  const head = 'd'.repeat(40);
  const attempt = async (park) => {
    const fixture = shipyardFixture();
    try {
      const rows = { tickets: { [fixture.id]: ticketRow(), 'T-01-02': ticketRow({ branch: 'ticket/T-01-02-demo' }) } };
      writeJson(path.join(fixture.graphDir, 'tickets.json'), rows);
      writeJson(path.join(fixture.graphDir, 'delivery-state.json'), {
        [fixture.id]: { ready: true, status: 'pr-open', pr: 501, draft: false, head_sha: head, branch: ticketRow().branch,
          base: 'main', checks: { total: 2, failing: 1, pending: 0 } },
        'T-01-02': { ready: true, status: 'pending' },
      });
      writeJson(path.join(fixture.graphDir, 'ci-causes.json'), { schema: 'shipyard.ci-causes.v1', causes: { '0123456789abcdef': {
        file: 'x.js', error_class: 'e', base: { pr: 9, head },
        tickets: { [fixture.id]: { head, at: '2026-01-01T00:00:00.000Z' } },
        repair: { attempts: 0, tickets: ['T-01-02'] } } } });
      if (park === 'run') writeJson(path.join(fixture.graphDir, 'delivery-front.json'), { parked_by_run: ['T-01-02'] });
      if (park === 'escalation') writeJson(path.join(fixture.graphDir, 'escalations.json'), { tickets: { 'T-01-02': { reason: 'needs a human' } } });
      try {
        await deliverDispatch.launch(['--runtime', 'claude', '--ticket', fixture.id, '--role', 'pr-sentinel'], {
          cwd: fixture.root, stateDir: sharedStateDir,
          spawn() { return { pid: 999999, unref() {}, on() {} }; },
        });
        return null;
      } catch (error) { return error; }
    } finally { cleanup(fixture.root); }
  };
  const held = await attempt(null);
  assert.ok(held && held.code === 'NOT_ACTIONABLE', 'the unparked control must refuse');
  for (const park of ['run', 'escalation']) {
    const got = await attempt(park);
    assert.ok(!got || got.code !== 'NOT_ACTIONABLE', `${park}: ${got && got.message}`);
  }
});

done();
