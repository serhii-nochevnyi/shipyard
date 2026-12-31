'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture } = require('./rc55-fixture.cjs');
const validator = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/validate-graph.cjs');

function plan(f, phaseDir, id, jira) {
  const [, phase, number] = id.split('-');
  f.write(`.planning/phases/${phaseDir}/${phase}-${number}-PLAN.md`, `---
phase: ${phase}
plan: "${number}"
title: "Add widget ${id}"
type: implementation
wave: 1
depends_on: []
files_modified: [src/${id}.js]
requirements: [REQ-1]
delivery:
  ticket: ${id}
  risk: low
  human_checkpoint: false
${jira ? `  jira: ${jira}\n` : ''}---
## Goal
Build.

## Acceptance criteria

- REQ-1: the widget is built.
`);
}

function validate(f) {
  const result = spawnSync(process.execPath, [validator], { cwd: f.root, env: f.env, encoding: 'utf8' });
  const graph = result.status === 0
    ? JSON.parse(fs.readFileSync(path.join(f.root, '.planning/graph/tickets.json'), 'utf8')) : null;
  return { result, graph, output: result.stdout + result.stderr };
}

function setup(t, epicJira) {
  const f = fixture(t);
  plan(f, '01-widgets', 'T-01-01', 'APP-11');
  plan(f, '02-gadgets', 'T-02-01', null);
  if (epicJira !== undefined) f.write('.planning/config.json', JSON.stringify({ delivery_pipeline: { epic_jira: epicJira } }));
  return f;
}

test('without epic_jira the epic key is still the first ticket key and names the branch', t => {
  const { result, graph, output } = validate(setup(t));
  assert.equal(result.status, 0, output);
  assert.equal(graph.epics['1'].jira, 'APP-11');
  assert.equal(graph.epics['1'].branch, 'feat/APP-11-widgets');
  assert.equal(graph.epics['2'].jira, null);
  assert.equal(graph.epics['2'].branch, 'feat/gadgets');
});

test('a configured epic key wins for the epic record and branch, by padded phase or directory name', t => {
  const { result, graph, output } = validate(setup(t, { '01': 'APP-100', '02-gadgets': 'APP-200' }));
  assert.equal(result.status, 0, output);
  assert.equal(graph.epics['1'].jira, 'APP-100');
  assert.equal(graph.epics['1'].branch, 'feat/APP-100-widgets');
  assert.equal(graph.epics['2'].jira, 'APP-200');
  assert.equal(graph.epics['2'].branch, 'feat/APP-200-gadgets');
  assert.equal(graph.tickets['T-01-01'].jira, 'APP-11');
  assert.equal(graph.tickets['T-01-01'].epic, 'feat/APP-100-widgets');
});

test('an invalid epic key is skipped with a warning and the default derivation stays', t => {
  const { result, graph, output } = validate(setup(t, { '1': 'not-a-key' }));
  assert.equal(result.status, 0, output);
  assert.match(output, /warning: delivery_pipeline\.epic_jira\."1".*not a Jira key/);
  assert.equal(graph.epics['1'].jira, 'APP-11');
});

test('an epic_jira entry matching no phase is reported', t => {
  const { result, output } = validate(setup(t, { '9': 'APP-900' }));
  assert.equal(result.status, 0, output);
  assert.match(output, /epic_jira\."9" matches no phase in the graph/);
});

for (const bytes of [65536, 65537, 97410, 98960]) test('Gate 2 checks executor delivery before accepting a ' + bytes + '-byte PLAN', t => {
  const f = fixture(t);
  plan(f, '26-repair', 'T-26-28', null);
  const rel = '.planning/phases/26-repair/26-28-PLAN.md';
  const file = path.join(f.root, rel);
  const original = fs.readFileSync(file);
  fs.appendFileSync(file, 'x'.repeat(bytes - original.length));
  const { result, graph, output } = validate(f);
  if (bytes <= 65536) {
    assert.equal(result.status, 0, output);
    const { deliverPlan } = require('../../plugins/delivery-pipeline/scripts/plan-delivery.cjs');
    const delivered = deliverPlan({ graphDir: path.join(f.root, '.planning/graph'), row: graph.tickets['T-26-28'] });
    assert.equal(Buffer.byteLength(delivered.plan.content), bytes);
    assert.match(delivered.plan.sha256, /^[a-f0-9]{64}$/);
  } else {
    assert.notEqual(result.status, 0);
    assert.match(output, /PLAN_UNDELIVERABLE.*too-large/);
    assert.equal(fs.existsSync(path.join(f.root, '.planning/graph/tickets.json')), false);
  }
});

test('Gate 2 warns about a title that publication would refuse, until the ticket has a pull request', (t) => {
  const f = setup(t);
  const file = path.join(f.root, '.planning/phases/01-widgets/01-01-PLAN.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"Add widget T-01-01"', '"Cover REQ-283 per ADR-054"'));
  const warned = validate(f);
  assert.equal(warned.result.status, 0, warned.output);
  assert.match(warned.output, /T-01-01: title will be refused at publication.*REQ-283.*ADR-054|T-01-01: title will be refused at publication.*ADR-054.*REQ-283/);
  f.write('.planning/graph/delivery-state.json', JSON.stringify({ 'T-01-01': { status: 'merged' } }));
  assert.doesNotMatch(validate(f).output, /T-01-01: title will be refused/);
});

function retitle(f, title) {
  const file = path.join(f.root, '.planning/phases/01-widgets/01-01-PLAN.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"Add widget T-01-01"', `"${title}"`));
}

function epicKey(f, key) {
  f.write('.planning/config.json', JSON.stringify({ delivery_pipeline: { epic_jira: { '1': key } } }));
}

test('a second validation keeps the recorded ticket and epic branch names after a title change', (t) => {
  const f = setup(t, { '1': 'APP-100' });
  const first = validate(f);
  assert.equal(first.result.status, 0, first.output);
  retitle(f, 'Rebuild the gizmo');
  plan(f, '01-widgets', 'T-01-02', null);
  plan(f, '03-gizmos', 'T-03-01', null);
  const second = validate(f);
  assert.equal(second.result.status, 0, second.output);
  const before = first.graph.tickets['T-01-01'];
  const after = second.graph.tickets['T-01-01'];
  assert.equal(after.title, 'Rebuild the gizmo');
  assert.equal(after.branch, before.branch);
  assert.equal(after.epic, before.epic);
  assert.equal(after.pr_base, before.pr_base);
  assert.equal(second.graph.epics['1'].branch, first.graph.epics['1'].branch);
  assert.equal(second.graph.tickets['T-01-02'].branch, 'feat/add-widget-t-01-02');
  assert.equal(second.graph.tickets['T-01-02'].epic, before.epic);
  assert.equal(second.graph.epics['3'].branch, 'feat/gizmos');
});

for (const [name, from, to] of [['added', null, 'APP-300'], ['changed', 'APP-100', 'APP-300']]) {
  test(`a Jira key ${name} before anything started replaces only the key segment`, (t) => {
    const f = setup(t);
    plan(f, '01-widgets', 'T-01-01', from);
    if (from) epicKey(f, from);
    const first = validate(f);
    assert.equal(first.result.status, 0, first.output);
    retitle(f, 'Rebuild the gizmo');
    const text = fs.readFileSync(path.join(f.root, '.planning/phases/01-widgets/01-01-PLAN.md'), 'utf8');
    f.write('.planning/phases/01-widgets/01-01-PLAN.md', from
      ? text.replace(`jira: ${from}`, `jira: ${to}`) : text.replace('  risk: low\n', `  risk: low\n  jira: ${to}\n`));
    epicKey(f, to);
    f.write('.planning/graph/delivery-state.json', JSON.stringify({ tickets: {
      'T-01-01': { branch: first.graph.tickets['T-01-01'].branch, pr: null, status: 'pending' },
    } }));
    const second = validate(f);
    assert.equal(second.result.status, 0, second.output);
    const after = second.graph.tickets['T-01-01'];
    assert.equal(after.branch, 'feat/APP-300-add-widget-t-01-01');
    assert.equal(second.graph.epics['1'].branch, 'feat/APP-300-widgets');
    assert.equal(after.epic, 'feat/APP-300-widgets');
    assert.equal(after.pr_base, 'feat/APP-300-widgets');
  });
}

for (const [name, start] of [
  ['a branched status', (f) => f.write('.planning/graph/delivery-state.json',
    JSON.stringify({ tickets: { 'T-01-01': { status: 'branched' } } }))],
  ['a recorded PR', (f) => f.write('.planning/graph/delivery-state.json',
    JSON.stringify({ tickets: { 'T-01-01': { status: 'pending', pr: 7 } } }))],
  ['a local ref', (f, names) => names.forEach((branch) => f.git('update-ref', `refs/heads/${branch}`, f.base))],
  ['an origin ref', (f, names) => names.forEach((branch) => f.git('update-ref', `refs/remotes/origin/${branch}`, f.base))],
]) test(`a Jira key change keeps both names with ${name}`, (t) => {
  const f = setup(t, { '1': 'APP-100' });
  const first = validate(f);
  assert.equal(first.result.status, 0, first.output);
  const names = [first.graph.tickets['T-01-01'].branch, first.graph.epics['1'].branch];
  plan(f, '01-widgets', 'T-01-01', 'APP-12');
  epicKey(f, 'APP-300');
  start(f, names);
  const second = validate(f);
  assert.equal(second.result.status, 0, second.output);
  assert.equal(second.graph.tickets['T-01-01'].branch, names[0]);
  assert.equal(second.graph.epics['1'].branch, names[1]);
  assert.equal(second.graph.tickets['T-01-01'].jira, 'APP-12');
  assert.equal(second.graph.epics['1'].jira, 'APP-300');
});

test('a started ticket keeps the epic name while an unstarted sibling takes its key', (t) => {
  const f = setup(t);
  plan(f, '01-widgets', 'T-01-02', null);
  const first = validate(f);
  assert.equal(first.result.status, 0, first.output);
  epicKey(f, 'APP-300');
  plan(f, '01-widgets', 'T-01-02', 'APP-12');
  f.write('.planning/graph/delivery-state.json', JSON.stringify({ tickets: { 'T-01-01': { status: 'merged', pr: 7 } } }));
  const second = validate(f);
  assert.equal(second.result.status, 0, second.output);
  assert.equal(second.graph.epics['1'].branch, first.graph.epics['1'].branch);
  assert.equal(second.graph.tickets['T-01-02'].branch, 'feat/APP-12-add-widget-t-01-02');
});

test('a removed Jira key leaves the recorded names', (t) => {
  const f = setup(t);
  const first = validate(f);
  assert.equal(first.result.status, 0, first.output);
  plan(f, '01-widgets', 'T-01-01', null);
  const second = validate(f);
  assert.equal(second.result.status, 0, second.output);
  assert.equal(second.graph.tickets['T-01-01'].branch, 'feat/APP-11-add-widget-t-01-01');
  assert.equal(second.graph.epics['1'].branch, 'feat/APP-11-widgets');
});

test('a Jira key change keeps the names when the target repository cannot be checked', (t) => {
  const f = setup(t);
  const file = '.planning/phases/01-widgets/01-01-PLAN.md';
  const remote = () => f.write(file, fs.readFileSync(path.join(f.root, file), 'utf8')
    .replace('  risk: low\n', '  risk: low\n  repo: acme/other\n'));
  remote();
  const first = validate(f);
  assert.equal(first.result.status, 0, first.output);
  plan(f, '01-widgets', 'T-01-01', 'APP-12');
  remote();
  const second = validate(f);
  assert.equal(second.result.status, 0, second.output);
  assert.equal(second.graph.tickets['T-01-01'].branch, 'feat/APP-11-add-widget-t-01-01');
  assert.equal(second.graph.epics['1'].branch, 'feat/APP-11-widgets');
});
