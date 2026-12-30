'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture } = require('./rc55-fixture.cjs');

const validator = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/validate-graph.cjs');
const doc = fs.readFileSync(path.resolve(__dirname, '../../plugins/delivery-pipeline/commands/decompose.md'), 'utf8');
const lines = doc.split('\n');
const start = lines.findIndex(l => l.includes('**Then ask once for the inputs the tickets need.**'));
const end = lines.findIndex(l => l.startsWith('4. The user wants changes'));
const block = start >= 0 && end > start ? lines.slice(start, end).join('\n') : '';

test('the inputs block exists after the pre-authorization paragraphs', () => {
  assert.ok(start >= 0, 'block heading present');
  assert.ok(end > start, 'block ends before step 4');
  const silence = lines.findIndex(l => l.includes('Silence is not consent.'));
  assert.ok(silence >= 0 && silence < start);
});

test('the block pins names, presence checks and no values', () => {
  for (const phrase of [
    'AskUserQuestion',
    'one question',
    '## Inputs',
    'a name and a presence check',
    'never a value',
    'do not store it',
    'no new frontmatter key',
    'validate-graph.cjs',
  ]) assert.ok(block.includes(phrase), `missing: ${phrase}`);
  assert.ok(!/^\s*[A-Z][A-Z0-9_]*=\S/m.test(block));
  assert.ok(!/export /.test(block));
});

test('the pre-authorization text is unchanged', () => {
  const before = lines.slice(0, Math.max(start, 0)).join('\n');
  assert.equal(before.split('The default is no pre-authorization.').length - 1, 1);
  assert.equal(before.split('Silence is not consent.').length - 1, 1);
});

test('a plan with an Inputs section validates and adds no ticket key', t => {
  const f = fixture(t);
  f.write('.planning/phases/01-widgets/01-01-PLAN.md', `---
phase: 1
plan: "01"
title: "Add widget"
type: implementation
wave: 1
depends_on: []
files_modified: [src/a.js]
requirements: [REQ-1]
delivery:
  ticket: T-01-01
  risk: low
  human_checkpoint: false
---
## Goal
Build.

## Inputs
- \`PAYMENT_API_KEY\`: signs sandbox charges; present when \`test -n "\${PAYMENT_API_KEY:-}"\`
- \`data/seed.csv\`: customer export a person supplies; present when \`test -f data/seed.csv\`
`);
  const r = spawnSync(process.execPath, [validator], { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const graph = JSON.parse(fs.readFileSync(path.join(f.root, '.planning/graph/tickets.json'), 'utf8'));
  const ticket = graph.tickets['T-01-01'];
  assert.ok(ticket);
  assert.ok(!('inputs' in ticket));
});

const VIEW = '.planning/graph/tickets.json';

function branchFixture(t) {
  const f = fixture(t);
  const plan = (number, explicit) => f.write(`.planning/phases/01-widgets/01-${number}-PLAN.md`, `---
phase: 1
plan: "${number}"
title: "Add widget ${number}"
type: implementation
wave: 1
depends_on: []
files_modified: [src/${number}.js]
requirements: [REQ-1]
delivery:
  ticket: T-01-${number}
  risk: low
  human_checkpoint: false
${explicit ? `  branch: ${explicit}\n` : ''}---
## Goal
Build.
`);
  const run = () => {
    const r = spawnSync(process.execPath, [validator], { cwd: f.root, env: f.env, encoding: 'utf8' });
    const graph = r.status === 0 ? JSON.parse(fs.readFileSync(path.join(f.root, VIEW), 'utf8')) : null;
    return { status: r.status, output: r.stdout + r.stderr, graph };
  };
  const record = (ticket, epic) => f.write(VIEW, JSON.stringify({
    epics: { 1: { branch: epic } },
    tickets: Object.fromEntries(Object.entries(ticket).map(([id, branch]) => [id, { branch }])),
  }));
  plan('01');
  return { f, plan, run, record };
}

test('a recorded name is kept although it does not follow the current naming rule', t => {
  const { run, record } = branchFixture(t);
  record({ 'T-01-01': 'ticket/T-01-01-old-slug' }, 'epic/01-old');
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.graph.tickets['T-01-01'].branch, 'ticket/T-01-01-old-slug');
  assert.equal(r.graph.tickets['T-01-01'].pr_base, 'epic/01-old');
  assert.equal(r.graph.epics['1'].branch, 'epic/01-old');
});

test('a live branch and then an explicit branch take priority over the recorded name', t => {
  const { f, plan, run, record } = branchFixture(t);
  record({ 'T-01-01': 'feat/recorded' }, 'feat/widgets');
  f.write('.planning/graph/delivery-state.json', JSON.stringify({ 'T-01-01': { pr_branch: 'ticket/T-01-01-live' } }));
  assert.equal(run().graph.tickets['T-01-01'].branch, 'ticket/T-01-01-live');
  plan('01', 'feat/explicit');
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.graph.tickets['T-01-01'].branch, 'feat/explicit');
});

for (const [name, explicit] of [['unsafe', 'feat/a..b'], ['off-rule', 'ticket/T-01-01-x']]) {
  test(`an ${name} explicit branch still fails when a name is recorded`, t => {
    const { plan, run, record } = branchFixture(t);
    record({ 'T-01-01': 'feat/recorded' }, 'feat/widgets');
    plan('01', explicit);
    const r = run();
    assert.notEqual(r.status, 0);
    assert.match(r.output, /T-01-01: delivery\.branch .*expected form: feat\/add-widget-01/);
  });
}

for (const [name, view] of [
  ['corrupt', '{"tickets":'],
  ['null', 'null'],
  ['empty', '{}'],
  ['unsafe', JSON.stringify({ epics: { 1: { branch: '--upload-pack=x' } }, tickets: { 'T-01-01': { branch: 'feat/a..b' } } })],
  ['mistyped', JSON.stringify({ epics: { 1: { branch: ['feat/x'] } }, tickets: { 'T-01-01': { branch: 7 } } })],
]) test(`a ${name} previous view falls back to the computed names`, t => {
  const { f, run } = branchFixture(t);
  f.write(VIEW, view);
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.graph.tickets['T-01-01'].branch, 'feat/add-widget-01');
  assert.equal(r.graph.epics['1'].branch, 'feat/widgets');
  if (name === 'corrupt' || name === 'null') assert.match(r.output, /warning: .*tickets\.json.*computed/);
  if (name === 'unsafe' || name === 'mistyped') {
    assert.match(r.output, /warning: T-01-01: recorded branch .* ignored/);
    assert.match(r.output, /warning: phase 1: recorded branch .* ignored/);
  }
});

for (const [ticket, epic] of [
  ['main', 'master'],
  ['master', 'main'],
  ['develop', 'release/1.2'],
  ['epic/01-widgets', 'ticket/T-01-01-x'],
]) test(`a recorded ${ticket} or ${epic} is not a ticket or epic branch`, t => {
  const { run, record } = branchFixture(t);
  record({ 'T-01-01': ticket }, epic);
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.graph.tickets['T-01-01'].branch, 'feat/add-widget-01');
  assert.equal(r.graph.epics['1'].branch, 'feat/widgets');
  assert.match(r.output, /warning: T-01-01: recorded branch .* ignored/);
});

test('a first validation warns about no recorded name', t => {
  const { run } = branchFixture(t);
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.doesNotMatch(r.output, /recorded branch|previous view/);
});

test('two tickets ending with the same branch still fail', t => {
  const { plan, run, record } = branchFixture(t);
  plan('02');
  record({ 'T-01-01': 'feat/same', 'T-01-02': 'feat/same' }, 'feat/widgets');
  const recorded = run();
  assert.notEqual(recorded.status, 0);
  assert.match(recorded.output, /DUPLICATE_BRANCH: T-01-01, T-01-02/);
  record({ 'T-01-01': 'feat/same' }, 'feat/widgets');
  plan('02', 'feat/same');
  const explicit = run();
  assert.notEqual(explicit.status, 0);
  assert.match(explicit.output, /DUPLICATE_BRANCH: T-01-01, T-01-02/);
});
