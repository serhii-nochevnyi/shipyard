'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '../..');
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-lineage-spike-')));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

const PATCHES = {
  core: {
    file: 'plugins/delivery-pipeline/scripts/code-review-core.cjs',
    normalize: ["round > ROUND_CEILING || !['full', 'delta']", "round > BOUND || !['full', 'delta']"],
    extension: ["    if (round > ROUND_CAP) fail('INVALID_RESULT', 'invalid review extension');\n", ''],
  },
  artifact: {
    file: 'plugins/delivery-pipeline/scripts/role-artifact.cjs',
    seal: ['result.review_round > core.ROUND_CEILING', 'result.review_round > BOUND'],
    replay: ["lineage.active.size >= require('./code-review-core.cjs').ROUND_CEILING", 'lineage.active.size >= BOUND'],
  },
};

const VARIANTS = {
  A: { normalize: null, seal: null, replay: null, extension: false },
  B: { normalize: 32, seal: 32, replay: 32, extension: false },
  C: { normalize: 32, seal: 32, replay: 32, extension: true },
  D: { normalize: 64, seal: 64, replay: 32, extension: true },
};

function replaceOnce(text, [from, to], label) {
  const count = text.split(from).length - 1;
  if (count !== 1) throw new Error(`${label}: target occurs ${count} times, expected exactly once`);
  return text.replace(from, () => to);
}

function buildScratch(name, variant) {
  const root = path.join(work, 'scratch-' + name);
  fs.cpSync(path.join(repoRoot, 'plugins/delivery-pipeline'), path.join(root, 'plugins/delivery-pipeline'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'tests/fixtures/code-review'), path.join(root, 'tests/fixtures/code-review'), { recursive: true });
  const bound = value => value === null ? null : String(value);
  const edit = (file, steps) => {
    const target = path.join(root, file);
    let text = fs.readFileSync(target, 'utf8');
    for (const [label, pair, value] of steps) {
      if (value === null) continue;
      text = replaceOnce(text, [pair[0], pair[1].replace('BOUND', bound(value))], label);
    }
    fs.writeFileSync(target, text);
  };
  edit(PATCHES.core.file, [['normalize', PATCHES.core.normalize, variant.normalize]]);
  edit(PATCHES.artifact.file, [['seal', PATCHES.artifact.seal, variant.seal], ['replay', PATCHES.artifact.replay, variant.replay]]);
  if (variant.extension) edit(PATCHES.core.file, [['extension', PATCHES.core.extension, 1]]);
  return root;
}

const LINEAGE = String.raw`'use strict';
const os = require('node:os'), fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const cfg = JSON.parse(process.env.PROBE_CONFIG);
os.homedir = () => cfg.home;
const fixtures = require(path.join(cfg.scratch, 'tests/fixtures/code-review/artifact-fixture.cjs'));
const artifact = require(path.join(cfg.scratch, 'plugins/delivery-pipeline/scripts/role-artifact.cjs'));
const core = require(path.join(cfg.scratch, 'plugins/delivery-pipeline/scripts/code-review-core.cjs'));
const target = require(path.join(cfg.scratch, 'plugins/delivery-pipeline/scripts/architecture-target.cjs'));
const out = row => process.stdout.write(JSON.stringify(row) + '\n');
const f = fixtures.fixture('spike');
const readSource = file => fs.readFileSync(path.join(f.root, file), 'utf8');
const history = () => artifact.priorCodeReviewVerdicts({ worktreePath: f.root, repository: target.repositoryIdentity(f.root), phaseDir: f.phase });
const raw = JSON.parse(fs.readFileSync(path.join(cfg.scratch, 'tests/fixtures/code-review/review.json'), 'utf8'));
const options = cfg.runtime === 'codex' ? { runtime: 'codex' } : {};
const extension = cfg.withExtension ? undefined : null;
const summary = list => ({ total: list.length, authenticated: list.filter(v => v.answer_authenticated).length,
  firstUnauthenticated: (list.find(v => !v.answer_authenticated) || {}).review_round ?? null,
  flags: list.map(v => v.answer_authenticated ? 1 : 0).join('') });
let prior = null, last = null, lastRound = 0;
for (let round = 1; round <= cfg.maxRound; round++) {
  let stage = 'advance', row = { round };
  try {
    const binding = f.advance(round);
    let input;
    stage = 'input';
    if (round === 1) input = fixtures.retainPlanningInput(f, f.input(binding, 1, null, { ...raw, findings: [raw.findings[0]] }), f.root, null, options);
    else {
      const priorFindings = core.carryPriorFindings({ priorFindings: prior, deltaDiff: f.git(['diff', '--unified=50', prior.head, 'HEAD']), readSource });
      const blank = { review_completeness: 'complete', limitations: [], unresolved_sources: [], findings: [],
        dispositions: priorFindings.map(finding => ({ ref: finding.ref, disposition: 'unresolved', justification: 'still fails' })) };
      input = f.input(binding, round, prior.head, { ...blank, dispositions: [] }, extension);
      fixtures.setOriginalReview(input, blank, priorFindings);
      fixtures.retainPlanningInput(f, input, f.root, null, options);
    }
    stage = 'seal';
    const sealed = artifact.sealJudgment(input);
    stage = 'validate';
    artifact.validateJudgmentManifest({ ...input, artifactPath: sealed.artifact_ref, artifactDigest: sealed.artifact_digest });
    stage = 'sealed';
    last = input; lastRound = round;
  } catch (error) { row.code = error.code || null; row.message = String(error.message).split('\n')[0]; }
  row.stage = stage;
  const started = Date.now();
  try { const list = history(); prior = list.at(-1); row.history = summary(list); } catch (error) { row.historyError = String(error.code || '') + ' ' + String(error.message).split('\n')[0]; }
  row.historyMs = Date.now() - started;
  try { const current = f.lookup(); row.current = current ? { round: current.round, verdict: current.verdict, extension: !!current.extension } : null; }
  catch (error) { row.currentError = String(error.code || '') + ' ' + String(error.message).split('\n')[0]; }
  row.review_extension = last && round === lastRound ? !!last.result.review_extension : null;
  if (stage === 'sealed' && cfg.cost.includes(round)) {
    const child = cp.spawnSync(process.execPath, [path.join(cfg.work, 'cost.cjs')], { encoding: 'utf8',
      env: { ...process.env, PROBE_CONFIG: JSON.stringify({ ...cfg, root: f.root, phase: f.phase }) } });
    if (child.status !== 0) throw new Error('cost probe failed: ' + child.stderr);
    row.cost = JSON.parse(child.stdout.trim().split('\n').at(-1));
  }
  out(row);
  if (stage === 'sealed' && round === cfg.forceAfter) {
    const forced = { review_round: round + 1 };
    try { artifact.sealJudgment({ ...last, result: { ...last.result, review_round: round + 1 } }); forced.stage = 'sealed'; }
    catch (error) { forced.stage = 'seal'; forced.code = error.code || null; forced.message = String(error.message).split('\n')[0]; }
    out({ forced });
  }
  if (stage !== 'sealed') break;
}
if (cfg.cold) {
  const file = path.join(artifact.archiveAuthorityDirectory(f.root), 'catalogue.json');
  const envelope = JSON.parse(fs.readFileSync(file)), ids = Object.keys(envelope.payload.records).reverse();
  const records = Object.fromEntries(ids.map(id => [id, envelope.payload.records[id]]));
  fs.writeFileSync(file, JSON.stringify({ ...envelope, payload: { ...envelope.payload, records } }));
  const child = cp.spawnSync(process.execPath, [path.join(cfg.work, 'cost.cjs')], { encoding: 'utf8',
    env: { ...process.env, PROBE_CONFIG: JSON.stringify({ ...cfg, root: f.root, phase: f.phase }) } });
  if (child.status !== 0) throw new Error('cold probe failed: ' + child.stderr);
  out({ cold: JSON.parse(child.stdout.trim().split('\n').at(-1)) });
}
f.cleanup();
`;

const COST = String.raw`'use strict';
const os = require('node:os'), path = require('node:path'), cp = require('node:child_process');
const cfg = JSON.parse(process.env.PROBE_CONFIG);
os.homedir = () => cfg.home;
const real = cp.execFileSync;
let gitCalls = 0;
cp.execFileSync = function (command, ...rest) { if (command === 'git') gitCalls++; return real.call(this, command, ...rest); };
const artifact = require(path.join(cfg.scratch, 'plugins/delivery-pipeline/scripts/role-artifact.cjs'));
const target = require(path.join(cfg.scratch, 'plugins/delivery-pipeline/scripts/architecture-target.cjs'));
const repository = target.repositoryIdentity(cfg.root);
gitCalls = 0;
const started = process.hrtime.bigint();
const list = artifact.priorCodeReviewVerdicts({ worktreePath: cfg.root, repository, phaseDir: cfg.phase });
const ms = Number(process.hrtime.bigint() - started) / 1e6;
process.stdout.write(JSON.stringify({ records: list.length, authenticated: list.filter(v => v.answer_authenticated).length, flags: list.map(v => v.answer_authenticated ? 1 : 0).join(''), git: gitCalls, ms: Math.round(ms) }) + '\n');
`;

function childEnvironment(name) {
  const base = path.join(work, 'env-' + name);
  const dirs = ['home', 'codex', 'claude', 'tmp', 'config', 'cache', 'state', 'data', 'runtime'];
  for (const dir of dirs) fs.mkdirSync(path.join(base, dir), { recursive: true, mode: 0o700 });
  const gitconfig = path.join(base, 'gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Spike\n\temail = spike@example.test\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
  return { env: { PATH: process.env.PATH, HOME: path.join(base, 'home'), CODEX_HOME: path.join(base, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(base, 'claude'), TMPDIR: path.join(base, 'tmp'), TMP: path.join(base, 'tmp'), TEMP: path.join(base, 'tmp'),
    XDG_CONFIG_HOME: path.join(base, 'config'), XDG_CACHE_HOME: path.join(base, 'cache'), XDG_STATE_HOME: path.join(base, 'state'),
    XDG_DATA_HOME: path.join(base, 'data'), XDG_RUNTIME_DIR: path.join(base, 'runtime'), GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' },
  home: path.join(base, 'home') };
}

function run(script, config, environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: work, env: { ...environment.env, PROBE_CONFIG: JSON.stringify(config) } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => {
      if (status !== 0) return reject(new Error(`probe ${config.name} exited ${status}\n${stderr}`));
      const rows = stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
      resolve({ rows: rows.filter(row => row.round !== undefined), forced: rows.find(row => row.forced)?.forced ?? null,
        cold: rows.find(row => row.cold)?.cold ?? null });
    });
  });
}

const PLAN = [
  { variant: 'A', maxRound: 6, withExtension: true, cost: [], forceAfter: 5 },
  { variant: 'B', maxRound: 4, withExtension: false, cost: [], label: 'B-without-extension' },
  { variant: 'B', maxRound: 7, withExtension: true, cost: [], label: 'B-with-extension' },
  { variant: 'C', maxRound: 33, withExtension: false, cost: [8, 16, 32], forceAfter: 32, cold: true },
  { variant: 'D', maxRound: 34, withExtension: false, cost: [], cold: true, runtimes: ['claude'] },
];

let cached = null;
function results() {
  if (cached) return cached;
  fs.writeFileSync(path.join(work, 'lineage.cjs'), LINEAGE);
  fs.writeFileSync(path.join(work, 'cost.cjs'), COST);
  const scratch = Object.fromEntries(Object.entries(VARIANTS).map(([name, variant]) => [name, buildScratch(name, variant)]));
  cached = Promise.all(PLAN.flatMap(plan => (plan.runtimes || ['claude', 'codex']).map(async runtime => {
    const label = plan.label || plan.variant, environment = childEnvironment(label + '-' + runtime);
    const config = { name: label + '-' + runtime, scratch: scratch[plan.variant], work, runtime, home: environment.home,
      maxRound: plan.maxRound, withExtension: plan.withExtension, cost: plan.cost, forceAfter: plan.forceAfter ?? 0, cold: !!plan.cold };
    return [label + ':' + runtime, await run(path.join(work, 'lineage.cjs'), config, environment)];
  }))).then(entries => {
    const found = Object.fromEntries(entries);
    if (process.env.REVIEW_LINEAGE_SPIKE_DUMP) fs.writeFileSync(process.env.REVIEW_LINEAGE_SPIKE_DUMP, JSON.stringify(found, null, 1));
    return found;
  });
  return cached;
}

const sealedThrough = (rows, depth) => rows.slice(0, depth).every((row, index) => row.round === index + 1 && row.stage === 'sealed');

test('every patch target occurs exactly once and nothing under plugins, capabilities or tests/fixtures changes', async () => {
  const before = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', 'plugins', 'capabilities', 'tests/fixtures'], { encoding: 'utf8' });
  await results();
  const after = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', 'plugins', 'capabilities', 'tests/fixtures'], { encoding: 'utf8' });
  assert.equal(after, before);
  assert.equal(after, '');
  assert.throws(() => replaceOnce('x', ['y', 'z'], 'absent'), /occurs 0 times/);
  assert.throws(() => replaceOnce('yy', ['y', 'z'], 'twice'), /occurs 2 times/);
});

for (const runtime of ['claude', 'codex']) {
  test(`variant A seals rounds 1 to 5 and refuses round 6 on the ${runtime} runtime`, async () => {
    const { rows, forced } = (await results())['A:' + runtime];
    assert.ok(sealedThrough(rows, 5));
    assert.equal(rows.length, 6);
    assert.deepEqual([rows[5].stage, rows[5].code], ['input', 'INVALID_RESULT']);
    assert.equal(rows[5].message, 'invalid review round or scope');
    assert.deepEqual(rows[4].history, { total: 5, authenticated: 5, firstUnauthenticated: null, flags: '11111' });
    assert.deepEqual([forced.stage, forced.code, forced.message], ['seal', 'INVALID_RESULT', 'invalid code-review round, scope or prior_head']);
  });

  test(`variant B refuses a fourth lineage review without an extension and seals it with one on the ${runtime} runtime`, async () => {
    const found = await results();
    const without = found['B-without-extension:' + runtime].rows;
    assert.ok(sealedThrough(without, 3));
    assert.deepEqual([without[3].round, without[3].stage, without[3].code, without[3].message],
      [4, 'input', 'INVALID_RESULT', 'invalid review extension']);
    const withExtension = found['B-with-extension:' + runtime].rows;
    assert.ok(sealedThrough(withExtension, 7));
    assert.deepEqual(withExtension.map(row => row.review_extension), [false, false, false, true, true, true, true]);
    assert.equal(withExtension[6].history.flags, '1111111');
    assert.deepEqual(withExtension[6].current, { round: 7, verdict: 'needs-fix', extension: true });
  });

  test(`variant C seals and authenticates depths 7, 24 and 32 and refuses review 33 on the ${runtime} runtime`, async () => {
    const { rows, forced, cold } = (await results())['C:' + runtime];
    assert.ok(sealedThrough(rows, 32));
    for (const depth of [7, 24, 32]) {
      const flags = '1'.repeat(depth);
      assert.deepEqual(rows[depth - 1].history, { total: depth, authenticated: depth, firstUnauthenticated: null, flags }, 'depth ' + depth);
      assert.equal(rows[depth - 1].current.round, depth);
      assert.equal(rows[depth - 1].review_extension, false);
    }
    assert.equal(rows.length, 33);
    assert.deepEqual(cold, { records: 32, authenticated: 32, flags: '1'.repeat(32), git: 478, ms: cold.ms });
    assert.deepEqual([rows[32].stage, rows[32].code, rows[32].message], ['input', 'INVALID_RESULT', 'invalid review round or scope']);
    assert.deepEqual([forced.stage, forced.code, forced.message], ['seal', 'INVALID_RESULT', 'invalid code-review round, scope or prior_head']);
  });

  test(`the cost of reading a lineage of 8, 16 and 32 is recorded on the ${runtime} runtime`, async () => {
    const { rows } = (await results())['C:' + runtime];
    for (const depth of [8, 16, 32]) {
      const cost = rows[depth - 1].cost;
      assert.ok(Number.isInteger(cost.git) && cost.git > 0, 'git count at depth ' + depth);
      assert.equal(cost.records, depth);
      assert.equal(cost.authenticated, depth);
      assert.ok(cost.ms > 0);
    }
  });
}

test('variant D: with sealing bounds raised past 32 and the replay guard at 32, review 33 seals and review 34 is refused', async () => {
  const { rows, cold } = (await results())['D:claude'];
  assert.ok(sealedThrough(rows, 33));
  assert.equal(rows[32].history.flags, '1'.repeat(33));
  assert.deepEqual([rows[33].round, rows[33].stage, rows[33].code, rows[33].message],
    [34, 'seal', 'REVIEW_NATIVE_INVALID', 'original carried findings lack authenticated sealed source lineage']);
  assert.deepEqual([cold.records, cold.authenticated, cold.flags], [33, 1, '1' + '0'.repeat(32)]);
});
