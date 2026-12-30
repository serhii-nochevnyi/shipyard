'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'plugins', 'delivery-pipeline', 'scripts', 'gsd-sync.cjs');
const STATE_SYNC = path.join(ROOT, 'plugins', 'delivery-pipeline', 'scripts', 'state-sync.cjs');
const sync = require(SCRIPT);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function testEnv(root) {
  const env = { ...process.env, HOME: path.join(root, 'home') };
  for (const key of Object.keys(env)) {
    if (/^(?:SHIPYARD_|GSD_|CLAUDE_|CODEX_)/.test(key)
        || key === 'NODE_OPTIONS' || key === 'NODE_PATH') delete env[key];
  }
  fs.mkdirSync(env.HOME, { recursive: true });
  return env;
}

function project({ integration = 'Verdict: passed\n\n## Verification evidence\n- node --test tests/unit/gsd-sync.test.cjs: exit 0', merged = true, conflict = false, plan = 1, coreValue = 'One truthful workflow' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gsd-sync-'));
  const graph = path.join(root, '.planning', 'graph');
  const phase = path.join(root, '.planning', 'phases', '01-foundation');
  write(path.join(root, '.planning', 'PROJECT.md'), `# shipyard\n\n## Core Value\n${coreValue}\n`);
  write(path.join(root, '.planning', 'ROADMAP.md'), [
    '# Roadmap: shipyard', '', '## Requirements', '',
    '- **SYNC-01** — Native GSD state matches the delivery graph.', '',
    '## Phases', '', '### Phase 1: Foundation',
    '**Requirements**: SYNC-01', '',
  ].join('\n'));
  write(path.join(phase, '01-01-PLAN.md'), [
    '---', 'phase: 1', `plan: ${plan}`, 'title: "Projection"',
    'files_modified: [src/example.js]', 'requirements: [SYNC-01]',
    'delivery:', '  ticket: T-01-01', '  risk: low', '---', '',
    '## Goal', '', 'Create the projection.',
  ].join('\n'));
  write(path.join(phase, 'INTEGRATION.md'), `# Integration\n\n${integration}\n`);
  write(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
    'T-01-01': { phase: '1', title: 'Projection', files: ['src/example.js'] },
  } }));
  write(path.join(graph, 'delivery-state.json'), JSON.stringify({
    'T-01-01': merged ? { status: 'merged', pr: 7, since: '2026-09-10T10:00:00Z' } : { status: 'pr-open', pr: 7 },
  }));
  if (conflict) write(path.join(root, '.planning', 'STATE.md'), '# human-owned state\n');
  return root;
}

function run(root, args = []) {
  return spawnSync(process.execPath, [SCRIPT, '--json', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: testEnv(root),
  });
}

const PHASE_TITLES = ['Foundation', 'Second', 'Third'];

function multiPhaseProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gsd-sync-multi-'));
  const graph = path.join(root, '.planning', 'graph');
  write(path.join(root, '.planning', 'PROJECT.md'), '# shipyard\n\n## Core Value\nOne truthful workflow\n');
  const roadmap = ['# Roadmap: shipyard', '', '## Requirements', ''];
  PHASE_TITLES.forEach((_, i) => roadmap.push(`- **SYNC-0${i + 1}** — Requirement for phase ${i + 1}.`));
  roadmap.push('', '## Phases', '');
  PHASE_TITLES.forEach((title, i) => roadmap.push(`### Phase ${i + 1}: ${title}`, `**Requirements**: SYNC-0${i + 1}`, ''));
  write(path.join(root, '.planning', 'ROADMAP.md'), roadmap.join('\n'));
  const tickets = {};
  const state = {};
  PHASE_TITLES.forEach((title, i) => {
    const n = i + 1;
    const dirName = `0${n}-${title.toLowerCase()}`;
    const ticket = `T-0${n}-01`;
    const phaseDir = path.join(root, '.planning', 'phases', dirName);
    write(path.join(phaseDir, `0${n}-01-PLAN.md`), [
      '---', `phase: ${n}`, 'plan: 1', `title: "${title} projection"`,
      'files_modified: [src/example.js]', `requirements: [SYNC-0${n}]`,
      'delivery:', `  ticket: ${ticket}`, '  risk: low', '---', '',
      '## Goal', '', `Deliver phase ${n}.`,
    ].join('\n'));
    write(path.join(phaseDir, 'INTEGRATION.md'), '# Integration\n\nVerdict: passed\n\n## Verification evidence\n- node --test tests/unit/gsd-sync.test.cjs: exit 0\n');
    tickets[ticket] = { phase: String(n), title: `${title} projection`, files: ['src/example.js'] };
    state[ticket] = { status: 'merged', pr: 100 + n, since: '2026-09-10T10:00:00Z' };
  });
  write(path.join(graph, 'tickets.json'), JSON.stringify({ tickets }));
  write(path.join(graph, 'delivery-state.json'), JSON.stringify(state));
  return root;
}

function undeclaredPhaseProject() {
  const root = project();
  const phaseDir = path.join(root, '.planning', 'phases', '02-undeclared');
  fs.unlinkSync(path.join(root, '.planning', 'phases', '01-foundation', '01-01-PLAN.md'));
  const ticketsFile = path.join(root, '.planning', 'graph', 'tickets.json');
  const stateFile = path.join(root, '.planning', 'graph', 'delivery-state.json');
  const tickets = {};
  const state = {};
  for (let index = 1; index <= 3; index += 1) {
    const ticket = `T-02-0${index}`;
    write(path.join(phaseDir, `02-0${index}-PLAN.md`), [
      '---', 'phase: 2', `plan: ${index}`, `title: "Undeclared ${index}"`,
      'files_modified: [src/example.js]', 'requirements: [SYNC-01]',
      'delivery:', `  ticket: ${ticket}`, '  risk: low', '---', '',
      `## Goal\n\nDeliver plan ${index}.`,
    ].join('\n'));
    tickets[ticket] = { phase: '2', title: `Undeclared ${index}`, files: ['src/example.js'] };
    state[ticket] = { status: 'merged', pr: 20 + index, since: '2026-09-10T10:00:00Z' };
  }
  write(ticketsFile, JSON.stringify({ tickets }));
  write(stateFile, JSON.stringify(state));
  return root;
}

function stateSyncProject(gsdSync) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-state-sync-gsd-'));
  const graphDir = path.join(root, '.planning', 'graph');
  const phaseDir = path.join(root, '.planning', 'phases', '01-projection');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  write(path.join(root, '.planning', 'config.json'), JSON.stringify({
    git: { base_branch: 'main' },
    pipeline: { gsd_sync: gsdSync },
  }));
  write(path.join(graphDir, 'tickets.json'), JSON.stringify({ tickets: {
    'T-01-01': { phase: '1', branch: 'ticket/T-01-01-projection', title: 'projection', depends_on: [], risk: 'low' },
  } }));
  write(path.join(phaseDir, '01-01-PLAN.md'), [
    '---', 'phase: 1', 'plan: 1', 'title: Projection',
    'files_modified: [src/example.js]', 'requirements: [SYNC-01]',
    'delivery:', '  ticket: T-01-01', '  risk: low', '---', '',
    '## Goal', '', 'Exercise state-sync GSD projection behavior.',
  ].join('\n'));
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/usr/bin/env node',
    "'use strict';",
    'const args = process.argv.slice(2);',
    "if (args[0] === 'pr' && args[1] === 'list') process.stdout.write('[]');",
    "else if (args[0] === 'api') process.stdout.write('main\\n');",
    "else if (args[0] === 'repo' && args[1] === 'view') process.stdout.write('main\\n');",
    "else { process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n'); process.exitCode = 2; }",
    '',
  ].join('\n'), { mode: 0o755 });
  return { root, bin };
}

function runStateSync(projectFixture) {
  const env = testEnv(projectFixture.root);
  for (const key of Object.keys(env)) {
    if (/^(?:GH_|GITHUB_)/.test(key)) delete env[key];
  }
  env.PATH = projectFixture.bin + path.delimiter + env.PATH;
  return spawnSync(process.execPath, [STATE_SYNC], {
    cwd: projectFixture.root,
    encoding: 'utf8',
    env,
    timeout: 20000,
  });
}

function phasePaths(root, n, dirName) {
  const dir = path.join(root, '.planning', 'phases', dirName);
  return {
    summary: path.join(dir, `0${n}-01-SUMMARY.md`),
    uat: path.join(dir, `${dirName}-UAT.md`),
    verification: path.join(dir, `${dirName}-VERIFICATION.md`),
  };
}

function readAll(paths) {
  return Object.fromEntries(Object.entries(paths).map(([key, file]) => [key, fs.readFileSync(file, 'utf8')]));
}

suite('gsd-sync — evidence projection');

test('canonicalizes ticket identities and rejects malformed CLI flags', () => {
  assert.equal(sync.canonicalTicket('t-1-2'), 'T-01-02');
  assert.equal(sync.canonicalTicket('2', 1), 'T-01-02');
  assert.equal(sync.integrationStatus('Round 1 was needs-fix\n## Verdict — `passed`').status, 'passed');
  assert.equal(sync.integrationStatus('## Verdict — failed (previously passed)').status, 'needs-fix');
  assert.equal(sync.verificationEvidence('## Verdict — `passed`').status, 'pending');
  const r = spawnSync(process.execPath, [SCRIPT, '--phase'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: testEnv(ROOT),
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--phase requires/);
});

test('keeps non-numeric plan ids, full core value, and incomplete summaries deterministic', () => {
  const root = project({
    merged: false,
    plan: 'alpha',
    coreValue: 'Keep delivery decisions truthful\nacross every generated artifact.',
  });
  const first = run(root);
  assert.equal(first.status, 0, first.stderr);
  const summaryPath = path.join(root, '.planning', 'phases', '01-foundation', '01-01-SUMMARY.md');
  const summary = fs.readFileSync(summaryPath, 'utf8');
  assert.match(summary, /^plan: alpha$/m);
  assert.doesNotMatch(summary, /NaN/);
  assert.doesNotMatch(summary, /^completed:/m);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8'), /Keep delivery decisions truthful across every generated artifact\./);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'REQUIREMENTS.md'), 'utf8'), /Keep delivery decisions truthful across every generated artifact\./);
  const before = fs.readFileSync(summaryPath, 'utf8');
  assert.equal(run(root).status, 0);
  assert.equal(fs.readFileSync(summaryPath, 'utf8'), before);
});

test('is not applicable when a project has no delivery plans', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gsd-no-delivery-'));
  write(path.join(root, '.planning', 'PROJECT.md'), '# shipyard\n');
  write(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.applicable, false);
});

test('does not treat a body delivery marker as conveyor applicability', () => {
  const root = project();
  const plan = path.join(root, '.planning', 'phases', '01-foundation', '01-01-PLAN.md');
  write(plan, [
    '---', 'phase: 1', 'plan: 1', 'title: Foundation',
    'files_modified: [src/example.js]', 'requirements: [SYNC-01]', '---', '',
    '## Notes', '', 'The prose mentions delivery: but is not a delivery plan.',
  ].join('\n'));
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).applicable, false);
});

test('fails closed when delivery state is missing or has no plan observation', () => {
  const root = project();
  const state = path.join(root, '.planning', 'graph', 'delivery-state.json');
  fs.unlinkSync(state);
  const missing = run(root);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /delivery-state\.json must be an object/);

  write(state, JSON.stringify({}));
  const absent = run(root);
  assert.equal(absent.status, 1);
  assert.match(absent.stdout, /T-01-01: delivery-state\.json has no observation/);
});

test('requires positive verification evidence before a passed phase', () => {
  const root = project({ integration: 'Verdict: passed' });
  assert.equal(run(root).status, 0);
  const dir = path.join(root, '.planning', 'phases', '01-foundation');
  const uat = fs.readFileSync(path.join(dir, '01-foundation-UAT.md'), 'utf8');
  const verification = fs.readFileSync(path.join(dir, '01-foundation-VERIFICATION.md'), 'utf8');
  assert.match(uat, /status: pending/);
  assert.match(verification, /status: human_needed/);
  assert.match(verification, /no verification evidence/i);
});

test('does not treat the uat-passed command name as a verification result', () => {
  const root = project({
    integration: 'Verdict: passed\n\n## Verification evidence\n- `gsd-tools phase uat-passed 1 --raw`',
  });
  assert.equal(run(root).status, 0);
  const verification = fs.readFileSync(
    path.join(root, '.planning', 'phases', '01-foundation', '01-foundation-VERIFICATION.md'),
    'utf8',
  );
  assert.match(verification, /status: human_needed/);
  assert.match(verification, /no positive repository-local verification result/i);
});

test('surfaces failed verification evidence as a phase gap', () => {
  const root = project({
    integration: 'Verdict: passed\n\n## Verification evidence\n- test-fast: failed',
  });
  assert.equal(run(root).status, 0);
  const dir = path.join(root, '.planning', 'phases', '01-foundation');
  const uat = fs.readFileSync(path.join(dir, '01-foundation-UAT.md'), 'utf8');
  const verification = fs.readFileSync(path.join(dir, '01-foundation-VERIFICATION.md'), 'utf8');
  assert.match(uat, /^status: failed$/m);
  assert.match(verification, /^status: gaps_found$/m);
  assert.match(verification, /verification evidence records a failed check/i);
});

test('keeps integration and verification UAT results independent', () => {
  const root = project({ integration: 'Verdict: passed\n\n## Verification\n- no repository-local result yet' });
  assert.equal(run(root).status, 0);
  const uat = fs.readFileSync(
    path.join(root, '.planning', 'phases', '01-foundation', '01-foundation-UAT.md'),
    'utf8',
  );
  assert.match(uat, /### 2\. Integration evidence is explicit[\s\S]*result: passed/);
  assert.match(uat, /### 3\. Phase verification is evidence-backed[\s\S]*result: pending/);
  assert.match(uat, /actual: pending — integration evidence has no positive repository-local verification result/);
});

test('preserves wrapped roadmap requirement descriptions', () => {
  const root = project();
  write(path.join(root, '.planning', 'ROADMAP.md'), [
    '# Roadmap: shipyard', '', '## Requirements', '',
    '- **SYNC-01** — Native GSD state matches',
    '  the delivery graph across every runtime.', '',
    '## Phases', '', '### Phase 1: Foundation',
    '**Requirements**: SYNC-01', '',
  ].join('\n'));
  assert.equal(run(root).status, 0);
  const requirements = fs.readFileSync(path.join(root, '.planning', 'REQUIREMENTS.md'), 'utf8');
  assert.match(requirements, /Native GSD state matches the delivery graph across every runtime\./);
});

test('writes a complete native projection and is idempotent', () => {
  const root = project();
  const first = run(root);
  assert.equal(first.status, 0, first.stderr);
  const result = JSON.parse(first.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.counts.plans, 1);
  assert.ok(fs.existsSync(path.join(root, '.planning', 'STATE.md')));
  assert.ok(fs.existsSync(path.join(root, '.planning', 'REQUIREMENTS.md')));
  assert.ok(fs.existsSync(path.join(root, '.planning', 'phases', '01-foundation', '01-01-SUMMARY.md')));
  const state = fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8');
  assert.match(state, /completed_plans: 1/);
  const before = fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8');
  const second = run(root);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8'), before);
  const check = run(root, ['--check', '--phase', '1']);
  assert.equal(check.status, 0, check.stderr);
});

test('check mode detects source drift without rewriting the projection', () => {
  const root = project();
  assert.equal(run(root).status, 0);
  const requirements = path.join(root, '.planning', 'REQUIREMENTS.md');
  const before = fs.readFileSync(requirements, 'utf8');
  const plan = path.join(root, '.planning', 'phases', '01-foundation', '01-01-PLAN.md');
  fs.appendFileSync(plan, '\nchanged source\n');
  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /stale|missing/);
  assert.equal(fs.readFileSync(requirements, 'utf8'), before);
});

test('ignores volatile delivery-front metadata in the source fingerprint', () => {
  const root = project();
  assert.equal(run(root).status, 0);
  write(path.join(root, '.planning', 'graph', 'delivery-front.json'), JSON.stringify({
    generated_at: '2026-09-11T07:00:00.000Z',
    observed_at: '2026-09-11T07:00:00.000Z',
    generation: 1,
    dispatches_applied_at: '2026-09-11T07:00:00.000Z',
    actionable: { execute: [], publish: [], fix: [], finalize: [], merge: [] },
  }));
  const before = fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8');
  write(path.join(root, '.planning', 'graph', 'delivery-front.json'), JSON.stringify({
    generated_at: '2026-09-11T08:00:00.000Z',
    observed_at: '2026-09-11T08:00:00.000Z',
    generation: 2,
    dispatches_applied_at: '2026-09-11T08:00:00.000Z',
    actionable: { execute: [], publish: [], fix: [], finalize: [], merge: [] },
  }));
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr || check.stdout);
  assert.equal(fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8'), before);
});

test('ignores heartbeat fields in delivery-state while tracking rendered facts', () => {
  const root = project();
  const first = run(root);
  assert.equal(first.status, 0, first.stderr);
  const initial = JSON.parse(first.stdout);
  const stateFile = path.join(root, '.planning', 'graph', 'delivery-state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state['T-01-01'].merge_state = 'CLEAN';
  state['T-01-01'].review_decision = 'APPROVED';
  state['T-01-01'].checks = { state: 'green', checked_at: '2026-09-11T08:00:00Z' };
  state['T-01-01'].head_sha = '1111111111111111111111111111111111111111';
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr || check.stdout);
  const current = JSON.parse(check.stdout);
  assert.equal(current.source_fingerprint, initial.source_fingerprint);
});

test('delivery facts invalidate the projection fingerprint', () => {
  const root = project();
  const first = run(root);
  assert.equal(first.status, 0, first.stderr);
  const initial = JSON.parse(first.stdout);
  const stateFile = path.join(root, '.planning', 'graph', 'delivery-state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state['T-01-01'].status = 'pr-open';
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  const current = JSON.parse(check.stdout);
  assert.notEqual(current.source_fingerprint, initial.source_fingerprint);
  assert.ok(current.blockers.some((item) => /stale|missing/.test(item)), current.blockers.join('; '));
});

test('a plan content edit changes only its own ticket summary', () => {
  const root = multiPhaseProject();
  assert.equal(run(root).status, 0);
  const paths = {
    ...Object.fromEntries(Object.entries(phasePaths(root, 1, '01-foundation')).map(([k, v]) => [`p1_${k}`, v])),
    ...Object.fromEntries(Object.entries(phasePaths(root, 2, '02-second')).map(([k, v]) => [`p2_${k}`, v])),
    state: path.join(root, '.planning', 'STATE.md'),
    requirements: path.join(root, '.planning', 'REQUIREMENTS.md'),
    roadmap: path.join(root, '.planning', 'ROADMAP.md'),
  };
  const before = readAll(paths);

  const plan = path.join(root, '.planning', 'phases', '01-foundation', '01-01-PLAN.md');
  fs.appendFileSync(plan, '\nAn additional implementation note.\n');
  assert.equal(run(root).status, 0);
  const after = readAll(paths);

  assert.notEqual(after.p1_summary, before.p1_summary);
  for (const key of ['p1_uat', 'p1_verification', 'p2_summary', 'p2_uat', 'p2_verification', 'state', 'requirements', 'roadmap']) {
    assert.equal(after[key], before[key], `${key} must stay byte-identical on an unrelated content-only plan edit`);
  }
});

test('a delivery status change invalidates its own summary and containing phase only', () => {
  const root = multiPhaseProject();
  assert.equal(run(root).status, 0);
  const p1 = phasePaths(root, 1, '01-foundation');
  const p2 = phasePaths(root, 2, '02-second');
  const before = { ...readAll(p1), ...Object.fromEntries(Object.entries(readAll(p2)).map(([k, v]) => [`other_${k}`, v])) };

  const stateFile = path.join(root, '.planning', 'graph', 'delivery-state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state['T-01-01'].status = 'pr-open';
  fs.writeFileSync(stateFile, JSON.stringify(state));
  assert.equal(run(root).status, 0);

  assert.notEqual(fs.readFileSync(p1.summary, 'utf8'), before.summary);
  assert.notEqual(fs.readFileSync(p1.uat, 'utf8'), before.uat);
  assert.notEqual(fs.readFileSync(p1.verification, 'utf8'), before.verification);
  assert.equal(fs.readFileSync(p2.summary, 'utf8'), before.other_summary);
  assert.equal(fs.readFileSync(p2.uat, 'utf8'), before.other_uat);
  assert.equal(fs.readFileSync(p2.verification, 'utf8'), before.other_verification);
});

test('moving a plan to a different phase invalidates both former and new phase outputs', () => {
  const root = multiPhaseProject();
  assert.equal(run(root).status, 0);
  const p1 = phasePaths(root, 1, '01-foundation');
  const p2 = phasePaths(root, 2, '02-second');
  const p3 = phasePaths(root, 3, '03-third');
  const before = {
    uat1: fs.readFileSync(p1.uat, 'utf8'), verification1: fs.readFileSync(p1.verification, 'utf8'),
    uat2: fs.readFileSync(p2.uat, 'utf8'), verification2: fs.readFileSync(p2.verification, 'utf8'),
    uat3: fs.readFileSync(p3.uat, 'utf8'), verification3: fs.readFileSync(p3.verification, 'utf8'),
  };

  const plan2 = path.join(root, '.planning', 'phases', '02-second', '02-01-PLAN.md');
  fs.writeFileSync(plan2, fs.readFileSync(plan2, 'utf8').replace('phase: 2', 'phase: 1'));
  assert.equal(run(root).status, 0);

  assert.notEqual(fs.readFileSync(p1.uat, 'utf8'), before.uat1);
  assert.notEqual(fs.readFileSync(p1.verification, 'utf8'), before.verification1);
  assert.notEqual(fs.readFileSync(p2.uat, 'utf8'), before.uat2);
  assert.notEqual(fs.readFileSync(p2.verification, 'utf8'), before.verification2);
  assert.equal(fs.readFileSync(p3.uat, 'utf8'), before.uat3);
  assert.equal(fs.readFileSync(p3.verification, 'utf8'), before.verification3);
});

test('a PROJECT.md core value edit changes only the global aggregates that read it', () => {
  const root = multiPhaseProject();
  assert.equal(run(root).status, 0);
  const p1 = phasePaths(root, 1, '01-foundation');
  const paths = {
    state: path.join(root, '.planning', 'STATE.md'),
    requirements: path.join(root, '.planning', 'REQUIREMENTS.md'),
    roadmap: path.join(root, '.planning', 'ROADMAP.md'),
    summary: p1.summary,
    uat: p1.uat,
    verification: p1.verification,
  };
  const before = readAll(paths);

  write(path.join(root, '.planning', 'PROJECT.md'), '# shipyard\n\n## Core Value\nA different truthful workflow\n');
  assert.equal(run(root).status, 0);
  const after = readAll(paths);

  assert.notEqual(after.state, before.state);
  assert.notEqual(after.requirements, before.requirements);
  assert.equal(after.roadmap, before.roadmap);
  assert.equal(after.summary, before.summary);
  assert.equal(after.uat, before.uat);
  assert.equal(after.verification, before.verification);
});

test('a membership edge change invalidates dependent globals and --check reports it read-only', () => {
  const root = multiPhaseProject();
  assert.equal(run(root).status, 0);
  const p1 = phasePaths(root, 1, '01-foundation');
  const p2 = phasePaths(root, 2, '02-second');
  const p3 = phasePaths(root, 3, '03-third');
  const paths = { ...p1, state: path.join(root, '.planning', 'STATE.md'), requirements: path.join(root, '.planning', 'REQUIREMENTS.md') };
  const before = readAll(paths);
  const beforeUnrelated = readAll(p3);

  const plan2 = path.join(root, '.planning', 'phases', '02-second', '02-01-PLAN.md');
  fs.writeFileSync(plan2, fs.readFileSync(plan2, 'utf8').replace('phase: 2', 'phase: 1'));

  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  const payload = JSON.parse(check.stdout);
  assert.ok(payload.blockers.some((b) => /01-foundation-UAT\.md/.test(b)), payload.blockers.join('; '));
  assert.ok(payload.blockers.some((b) => /01-foundation-VERIFICATION\.md/.test(b)), payload.blockers.join('; '));
  assert.ok(payload.blockers.some((b) => /02-second-UAT\.md/.test(b)), payload.blockers.join('; '));
  assert.ok(!payload.blockers.some((b) => /03-third/.test(b)), payload.blockers.join('; '));
  assert.deepStrictEqual(readAll(paths), before);
  assert.deepStrictEqual(readAll(p3), beforeUnrelated);

  assert.equal(run(root).status, 0);
  const after = readAll(paths);
  assert.notEqual(after.uat, before.uat);
  assert.notEqual(after.state, before.state);
  assert.notEqual(after.requirements, before.requirements);
  assert.deepStrictEqual(readAll(p3), beforeUnrelated);
});

test('counts changed files and diff bytes for a scoped status change against unrelated phases', () => {
  const root = multiPhaseProject();
  const first = run(root);
  assert.equal(first.status, 0, first.stderr);
  const firstPayload = JSON.parse(first.stdout);
  const generatedFiles = firstPayload.generated_files.map((rel) => path.join(root, rel));
  const before = new Map(generatedFiles.map((file) => [file, fs.readFileSync(file, 'utf8')]));

  const stateFile = path.join(root, '.planning', 'graph', 'delivery-state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state['T-01-01'].status = 'pr-open';
  fs.writeFileSync(stateFile, JSON.stringify(state));

  const second = run(root);
  assert.equal(second.status, 0, second.stderr);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.generated_files.length, firstPayload.generated_files.length);

  let changedCount = 0;
  let changedBytes = 0;
  const changedRelative = [];
  for (const file of generatedFiles) {
    const after = fs.readFileSync(file, 'utf8');
    const previous = before.get(file);
    if (after !== previous) {
      changedCount += 1;
      changedBytes += Math.abs(Buffer.byteLength(after) - Buffer.byteLength(previous));
      changedRelative.push(path.relative(root, file));
    }
  }
  assert.equal(changedCount, 6, changedRelative.join(', '));
  assert.ok(changedBytes > 0);
  assert.ok(!changedRelative.some((rel) => rel.includes('02-second') || rel.includes('03-third')), changedRelative.join(', '));
});

test('does not convert needs-fix integration into a green phase', () => {
  const root = project({ integration: 'Verdict: needs-fix' });
  assert.equal(run(root).status, 0);
  const dir = path.join(root, '.planning', 'phases', '01-foundation');
  const uat = fs.readFileSync(path.join(dir, '01-foundation-UAT.md'), 'utf8');
  const verification = fs.readFileSync(path.join(dir, '01-foundation-VERIFICATION.md'), 'utf8');
  assert.match(uat, /status: failed/);
  assert.match(uat, /result: failed/);
  assert.match(verification, /status: gaps_found/);
  assert.match(verification, /needs-fix|finding/i);
});

test('refuses to overwrite an unowned generated artifact', () => {
  const root = project({ conflict: true });
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not owned/);
  assert.equal(fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8'), '# human-owned state\n');
});

test('requires the ownership marker at the generated header', () => {
  const root = project();
  write(path.join(root, '.planning', 'STATE.md'), '# human-authored note\n\nThe shipyard:gsd-sync generated phrase is only documentation.\n');
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /not owned/);
});

test('malformed delivery plans remain applicable and block publication', () => {
  const root = project();
  const plan = path.join(root, '.planning', 'phases', '01-foundation', '01-01-PLAN.md');
  const raw = fs.readFileSync(plan, 'utf8').replace(/\n---\n\n## Goal/, '\n\n## Goal');
  write(plan, raw);
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /malformed frontmatter/);
});

test('three plans in one undeclared phase produce one summary warning and no blocker', () => {
  const root = undeclaredPhaseProject();
  const result = run(root);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.blockers, []);
  assert.deepEqual(payload.warnings, ['phase 2: 3 plan(s) not declared in ROADMAP.md']);
});

test('state-sync shows the GSD deprecation on projection failure and the final summary', () => {
  const warning = 'pipeline.gsd_sync is deprecated — rename it to delivery_pipeline.gsd_sync';
  const blocked = runStateSync(stateSyncProject(true));
  assert.equal(blocked.status, 1, `${blocked.stdout}\n${blocked.stderr}`);
  assert.ok(blocked.stdout.includes(`⚠ config: ${warning}`), `${blocked.stdout}\n${blocked.stderr}`);
  assert.match(blocked.stderr, /gsd-sync finalization blocked/, `${blocked.stdout}\n${blocked.stderr}`);

  const completed = runStateSync(stateSyncProject(false));
  assert.equal(completed.status, 0, `${completed.stdout}\n${completed.stderr}`);
  const finalLine = completed.stdout.trim().split('\n').slice(-1)[0];
  assert.ok(finalLine.endsWith(warning), finalLine);
});

test('renders open delivery records as uncertain rather than failed', () => {
  const root = project({ merged: false });
  assert.equal(run(root).status, 0);
  const verification = fs.readFileSync(path.join(root, '.planning', 'phases', '01-foundation', '01-foundation-VERIFICATION.md'), 'utf8');
  assert.match(verification, /\? UNCERTAIN/);
  assert.doesNotMatch(verification, /T-01-01 \| pr-open \| ✗ FAILED/);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8'), /T-01-01: delivery status is pr-open/);
});

test('does not stamp a global activity date as phase verification', () => {
  const root = project();
  assert.equal(run(root).status, 0);
  const verification = fs.readFileSync(path.join(root, '.planning', 'phases', '01-foundation', '01-foundation-VERIFICATION.md'), 'utf8');
  assert.doesNotMatch(verification, /^verified:/m);
});

test('adopts existing native artifacts only when explicitly requested', () => {
  const humanRoot = project({ conflict: true });
  const human = spawnSync(process.execPath, [SCRIPT, '--adopt-native'], {
    cwd: humanRoot,
    encoding: 'utf8',
    env: testEnv(humanRoot),
  });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /native adoption — \.planning\/STATE\.md/);

  const root = project({ conflict: true });
  const r = run(root, ['--adopt-native']);
  assert.equal(r.status, 0, r.stderr);
  const payload = JSON.parse(r.stdout);
  assert.deepStrictEqual(payload.adopted_files, ['.planning/STATE.md']);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8'), /shipyard:gsd-sync generated/);
});

test('publishes under the shared state lock', () => {
  assert.match(sync.run.toString(), /withLock\(lockDirFor\(ROOT\), 'state'/);
});

test('a phase held by a planning writer gets no phase file until the writer releases it', () => {
  const { createPlanningWriterLease } = require(path.join(ROOT, 'plugins', 'delivery-pipeline', 'scripts', 'planning-writer-lease.cjs'));
  const root = project();
  const realRoot = fs.realpathSync(root);
  const dir = path.join(realRoot, '.planning', 'phases', '01-foundation');
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gsd-lease-'));
  const runHeld = () => spawnSync(process.execPath, [SCRIPT, '--json'], {
    cwd: realRoot, encoding: 'utf8', env: { ...testEnv(root), SHIPYARD_PLANNING_WRITER_ROOT: stateRoot },
  });
  write(path.join(dir, '01-foundation-UAT.md'), '# stale\n');
  const lease = createPlanningWriterLease({ stateRoot, worktree: realRoot, phaseDir: dir });
  const held = lease.acquire({ owner: 'claude', base_revision: 'rev' });
  const before = fs.readdirSync(dir).sort();
  const deferred = runHeld();
  assert.equal(deferred.status, 0, deferred.stderr);
  const payload = JSON.parse(deferred.stdout);
  assert.ok(payload.warnings.some((w) => /phase 01-foundation projection deferred/.test(w)), JSON.stringify(payload.warnings));
  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'nothing in the held phase directory is created or removed');
  assert.equal(fs.readFileSync(path.join(dir, '01-foundation-UAT.md'), 'utf8'), '# stale\n');
  assert.ok(fs.existsSync(path.join(realRoot, '.planning', 'STATE.md')), 'project files outside the phase are still projected');
  lease.release(held);
  fs.rmSync(path.join(dir, '01-foundation-UAT.md'));
  const released = runHeld();
  assert.equal(released.status, 0, released.stderr);
  assert.ok(fs.existsSync(path.join(dir, '01-foundation-UAT.md')));
  assert.ok(fs.existsSync(path.join(dir, '01-foundation-VERIFICATION.md')));
});

const requirementsFile = (root) => path.join(root, '.planning', 'REQUIREMENTS.md');

function addHandRows(root) {
  const file = requirementsFile(root);
  const edits = [
    ['\n\n## Out of Scope', '\n\n### Earlier milestone\n- [x] **OLD-01**: Shipped before the roadmap was split.\n- [ ] **OLD-02**: Waits for a follow-up.\n\n## Out of Scope'],
    ['\n\n**Coverage:**', '\n| OLD-01 | Phase 1 | Complete |\n| OLD-02 | Follow-up | Deferred |\n\n**Coverage:**'],
    ['- v1 requirements: 3 total', '- v1 requirements: 5 total'],
    ['- Mapped to phases: 3', '- Mapped to phases: 4'],
    ['- Unmapped: 0 ✓', '- Unmapped: 1 ⚠️'],
  ];
  let text = fs.readFileSync(file, 'utf8');
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `fixture anchor is missing: ${from}`);
    text = text.replace(from, to);
  }
  fs.writeFileSync(file, text);
}

function mergedProject() {
  const root = multiPhaseProject();
  const first = run(root);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  addHandRows(root);
  return root;
}

function projectedPaths(root) {
  const phased = PHASE_TITLES.flatMap((title, i) => Object.entries(phasePaths(root, i + 1, `0${i + 1}-${title.toLowerCase()}`))
    .map(([key, file]) => [`p${i + 1}_${key}`, file]));
  return { ...Object.fromEntries(phased), requirements: requirementsFile(root), roadmap: path.join(root, '.planning', 'ROADMAP.md') };
}

function observe(root, change) {
  const file = path.join(root, '.planning', 'graph', 'delivery-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const ticket of Object.keys(state)) state[ticket] = change(ticket, state[ticket]);
  fs.writeFileSync(file, JSON.stringify(state));
}

const unfound = (status) => (ticket) => ({ branch: `ticket/${ticket}-projection`, pr: null, status, since: '2026-12-01T00:00:00Z' });

const changedKeys = (before, after) => Object.keys(before).filter((key) => before[key] !== after[key]);

for (const status of ['pending', 'branched']) {
  test(`merged plans observed ${status} without a PR keep their finished records`, () => {
    const root = mergedProject();
    const before = readAll(projectedPaths(root));
    observe(root, unfound(status));
    const result = run(root);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepStrictEqual(changedKeys(before, readAll(projectedPaths(root))), []);
    const check = run(root, ['--check']);
    assert.equal(check.status, 0, check.stdout);
  });
}

function settle(root) {
  const result = run(root);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const paths = { ...projectedPaths(root), state: path.join(root, '.planning', 'STATE.md') };
  const written = readAll(paths);
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stdout);
  assert.equal(run(root).status, 0);
  assert.deepStrictEqual(changedKeys(written, readAll(paths)), [], 'a second run changes nothing');
  return written;
}

test('a new roadmap requirement is added and newly verified requirements become checked', () => {
  const root = multiPhaseProject();
  const integration = path.join(root, '.planning', 'phases', '02-second', 'INTEGRATION.md');
  const verified = fs.readFileSync(integration, 'utf8');
  fs.writeFileSync(integration, '# Integration\n');
  assert.equal(run(root).status, 0);
  addHandRows(root);
  assert.match(fs.readFileSync(requirementsFile(root), 'utf8'), /- \[ \] \*\*SYNC-02\*\*/);

  const roadmapFile = path.join(root, '.planning', 'ROADMAP.md');
  fs.writeFileSync(roadmapFile, fs.readFileSync(roadmapFile, 'utf8')
    .replace('- **SYNC-03** — Requirement for phase 3.', '$&\n- **SYNC-04** — A later requirement.')
    .replace('**Requirements**: SYNC-03', '$&, SYNC-04'));
  fs.writeFileSync(integration, verified);
  const text = settle(root).requirements;

  assert.match(text, /- \[x\] \*\*SYNC-02\*\*/);
  assert.match(text, /\| SYNC-02 \| Phase 2 \| Complete \|/);
  assert.match(text, /\*\*SYNC-03\*\*: .*\n- \[x\] \*\*SYNC-04\*\*: A later requirement\.\n\n### Earlier milestone\n- \[x\] \*\*OLD-01\*\*/);
  assert.match(text, /\| OLD-02 \| Follow-up \| Deferred \|\n\| SYNC-04 \| Phase 3 \| Complete \|/);
  assert.match(text, /- v1 requirements: 6 total\n- Mapped to phases: 5\n- Unmapped: 1 ⚠️/);
});

for (const [name, fact] of [
  ['is open again', { pr: 101, status: 'pr-open' }],
  ['was closed with its branch kept', { pr: 101, status: 'branched' }],
  ['was closed with its branch deleted', { pr: 101, status: 'pending' }],
  ['merged under another number', { pr: 201, status: 'merged' }],
]) {
  test(`a merged plan whose PR ${name} has its summary rewritten`, () => {
    const root = mergedProject();
    const before = readAll(projectedPaths(root));
    observe(root, (ticket) => (ticket === 'T-01-01'
      ? { ...unfound('pending')(ticket), ...fact }
      : unfound('pending')(ticket)));
    const after = settle(root);
    assert.match(after.p1_summary, new RegExp(`^- Delivery status: ${fact.status}$`, 'm'));
    assert.match(after.p1_summary, new RegExp(`^- PR: #${fact.pr}$`, 'm'));
    assert.notEqual(after.p1_summary, before.p1_summary);
    assert.equal(after.p2_summary, before.p2_summary);
    assert.equal(after.p3_summary, before.p3_summary);
    assert.match(after.requirements, /- \[x\] \*\*SYNC-01\*\*/);
    assert.match(after.requirements, /\| SYNC-01 \| Phase 1 \| Complete \|/);
  });
}

for (const [name, fact] of [
  ['a PR number', { status: 'merged', since: '2026-12-01T00:00:00Z' }],
  ['a completion time', { status: 'merged', pr: 101 }],
  ['both', { status: 'merged' }],
]) {
  test(`a merged observation lacking ${name} takes it from the record`, () => {
    const root = mergedProject();
    const before = readAll(projectedPaths(root));
    observe(root, (ticket, entry) => (ticket === 'T-01-01' ? fact : entry));
    const after = settle(root);
    assert.deepStrictEqual(changedKeys(before, after).filter((key) => key !== 'state'), []);
  });
}

test('a plan text edit refreshes a summary only when the merge facts are observed', () => {
  const root = mergedProject();
  const before = readAll(projectedPaths(root));
  fs.appendFileSync(path.join(root, '.planning', 'phases', '01-foundation', '01-01-PLAN.md'), '\nA later note.\n');
  const observedState = fs.readFileSync(path.join(root, '.planning', 'graph', 'delivery-state.json'), 'utf8');
  observe(root, unfound('pending'));
  assert.equal(settle(root).p1_summary, before.p1_summary);

  write(path.join(root, '.planning', 'graph', 'delivery-state.json'), observedState);
  assert.notEqual(settle(root).p1_summary, before.p1_summary);
});

test('removed integration evidence changes the phase status and keeps the finished records', () => {
  const root = mergedProject();
  const before = readAll(projectedPaths(root));
  observe(root, unfound('pending'));
  fs.unlinkSync(path.join(root, '.planning', 'phases', '01-foundation', 'INTEGRATION.md'));
  const after = settle(root);
  assert.equal(after.p1_summary, before.p1_summary);
  assert.match(after.p1_verification, /\| T-01-01 \| merged \| ✓ VERIFIED \|/);
  assert.match(after.p1_verification, /^status: human_needed$/m);
  assert.match(after.p1_uat, /^status: pending$/m);
  assert.match(after.requirements, /- \[x\] \*\*SYNC-01\*\*/);
  assert.match(after.requirements, /\| SYNC-01 \| Phase 1 \| Complete \|/);
});

const edit = (file, from, to) => {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `fixture anchor is missing: ${from}`);
  fs.writeFileSync(file, text.replace(from, to));
};

test('a summary that is not the sync rendering of its facts is no merge record', () => {
  const root = mergedProject();
  const summary = phasePaths(root, 1, '01-foundation').summary;
  edit(summary, '- PR: #101', '- PR: #999\n- Added by hand.');
  observe(root, unfound('pending'));
  const check = run(root, ['--check']);
  assert.equal(check.status, 1, check.stdout);
  assert.match(check.stdout, /01-01-SUMMARY\.md is missing or stale/);
  assert.match(settle(root).p1_summary, /^- Delivery status: pending$/m);
});

test('trace rows are rewritten only inside the Traceability section', () => {
  const root = mergedProject();
  const table = '## Notes\n\n| Requirement | Owner | Note |\n|---|---|---|\n| SYNC-01 | platform | keep me |\n\n';
  edit(requirementsFile(root), '## Out of Scope', `${table}## Out of Scope`);
  assert.ok(settle(root).requirements.includes(table));
});

test('hand formatting of an owned requirements file survives the merge', () => {
  const root = mergedProject();
  const file = requirementsFile(root);
  edit(file, '- [x] **SYNC-01**: Requirement for phase 1.', '  - [x] **SYNC-01**: Requirement\n    for phase 1.');
  edit(file, '- [x] **SYNC-02**: Requirement for phase 2.', '  - [ ] **SYNC-02**: An older wording that\n    wraps onto a second line.');
  edit(file, '| SYNC-01 | Phase 1 | Complete |', '  | SYNC-01 | Phase 1 | Complete | a note |');
  edit(file, '| SYNC-02 | Phase 2 | Complete |', '| SYNC-02 | Phase 9 | In Progress | kept |');
  const text = settle(root).requirements;
  assert.ok(text.includes('\n  - [x] **SYNC-01**: Requirement\n    for phase 1.\n'), text);
  assert.ok(text.includes('\n  - [x] **SYNC-02**: Requirement for phase 2.\n- [x] **SYNC-03**'), text);
  assert.doesNotMatch(text, /wraps onto/);
  assert.ok(text.includes('\n  | SYNC-01 | Phase 1 | Complete | a note |\n| SYNC-02 | Phase 2 | Complete | kept |\n'), text);
  assert.equal(text.match(/\| SYNC-0[12] \|/g).length, 2);
});

test('a requirement id defined twice in the roadmap is listed once and checks clean', () => {
  const root = multiPhaseProject();
  edit(path.join(root, '.planning', 'ROADMAP.md'), '- **SYNC-02**', '- **SYNC-01** — A second wording.\n- **SYNC-02**');
  const text = settle(root).requirements;
  assert.equal(text.match(/\*\*SYNC-01\*\*/g).length, 1);
  assert.equal(text.match(/\| SYNC-01 \|/g).length, 1);
});

test('the intact generated files include those of a phase a planning writer holds', () => {
  const { createPlanningWriterLease } = require(path.join(ROOT, 'plugins', 'delivery-pipeline', 'scripts', 'planning-writer-lease.cjs'));
  const root = fs.realpathSync(mergedProject());
  const dir = path.join(root, '.planning', 'phases', '01-foundation');
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gsd-lease-'));
  assert.equal(run(root).status, 0);
  const lease = createPlanningWriterLease({ stateRoot, worktree: root, phaseDir: dir });
  const held = lease.acquire({ owner: 'claude', base_revision: 'rev' });
  const prior = process.env.SHIPYARD_PLANNING_WRITER_ROOT;
  process.env.SHIPYARD_PLANNING_WRITER_ROOT = stateRoot;
  try {
    const intact = sync.intactGeneratedFiles(path.join(root, '.planning', 'graph'));
    assert.ok(intact.has(path.join(dir, '01-foundation-UAT.md')));
    assert.ok(intact.has(path.join(dir, '01-foundation-VERIFICATION.md')));
  } finally {
    if (prior === undefined) delete process.env.SHIPYARD_PLANNING_WRITER_ROOT;
    else process.env.SHIPYARD_PLANNING_WRITER_ROOT = prior;
    lease.release(held);
  }
});

done();
