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

## Acceptance criteria
- REQ-1: the widget is added.
`);
  const r = spawnSync(process.execPath, [validator], { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const graph = JSON.parse(fs.readFileSync(path.join(f.root, '.planning/graph/tickets.json'), 'utf8'));
  const ticket = graph.tickets['T-01-01'];
  assert.ok(ticket);
  assert.ok(!('inputs' in ticket));
});

const VIEW = '.planning/graph/tickets.json';
const CITED = '\n## Acceptance criteria\n- REQ-1 holds.\n';

function branchFixture(t) {
  const f = fixture(t);
  const plan = (number, explicit, text = CITED, requirements = 'REQ-1') => f.write(`.planning/phases/01-widgets/01-${number}-PLAN.md`, `---
phase: 1
plan: "${number}"
title: "Add widget ${number}"
type: implementation
wave: 1
depends_on: []
files_modified: [src/${number}.js]
requirements: [${requirements}]
delivery:
  ticket: T-01-${number}
  risk: low
  human_checkpoint: false
${explicit ? `  branch: ${explicit}\n` : ''}---
## Goal
Build.
${text}`);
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

const STATE = '.planning/graph/delivery-state.json';
const gate = r => {
  assert.equal(r.status, 0, r.output);
  return r.graph.epics['1'].criterion_gate;
};

test('a new phase with no delivery state gets criterion_gate true', t => {
  const { run } = branchFixture(t);
  assert.equal(gate(run()), true);
});

test('a phase with one merged row and no earlier value gets criterion_gate false', t => {
  const { f, plan, run, record } = branchFixture(t);
  plan('02');
  record({ 'T-01-01': 'feat/add-widget-01' }, 'feat/widgets');
  f.write(STATE, JSON.stringify({ tickets: { 'T-01-01': { status: 'merged' }, 'T-01-02': { status: 'pending' } } }));
  assert.equal(gate(run()), false);
});

test('a phase with open pull requests and nothing merged gets criterion_gate true', t => {
  const { f, plan, run, record } = branchFixture(t);
  plan('02');
  record({ 'T-01-01': 'feat/add-widget-01' }, 'feat/widgets');
  f.write(STATE, JSON.stringify({ 'T-01-01': { status: 'pr-open' }, 'T-01-02': { status: 'branched' } }));
  assert.equal(gate(run()), true);
});

const sync = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts/gsd-sync.cjs');
const merged = JSON.stringify({ 'T-01-01': { status: 'merged', pr: 5, since: '2026-12-01T00:00:00Z' } });
const lines2 = (r, pattern) => r.output.split('\n').filter(line => pattern.test(line));
const NO_EVIDENCE = /warning: .*phase 1 .*no local delivery evidence.*old rules apply.*next run decides/;
const COMMIT = /must be committed before delivery/;
const phasePlan = (f, phase, slug) => f.write(`.planning/phases/0${phase}-${slug}/0${phase}-01-PLAN.md`, `---
phase: ${phase}
plan: "01"
title: "Add ${slug}"
type: implementation
wave: 1
depends_on: []
files_modified: [src/${slug}.js]
requirements: [REQ-1]
delivery:
  ticket: T-0${phase}-01
  risk: low
  human_checkpoint: false
---
## Goal
Build.
${CITED}`);

function recordedSummary(f, run) {
  assert.equal(run().status, 0);
  f.write('.planning/PROJECT.md', '# widgets\n\n## Core Value\nWidgets\n');
  f.write('.planning/ROADMAP.md', '# Roadmap: widgets\n\n## Requirements\n\n- **REQ-1** — Widgets.\n\n## Phases\n\n### Phase 1: Widgets\n**Requirements**: REQ-1\n');
  f.write(STATE, merged);
  const env = { ...f.env, SHIPYARD_GRAPH_DIR: path.join(f.root, '.planning/graph') };
  const r = spawnSync(process.execPath, [sync], { cwd: f.root, env, encoding: 'utf8' });
  const summary = path.join(f.root, '.planning/phases/01-widgets/01-01-SUMMARY.md');
  assert.ok(fs.existsSync(summary), r.stdout + r.stderr);
  fs.rmSync(path.join(f.root, STATE));
  fs.rmSync(path.join(f.root, VIEW));
  return summary;
}

test('a recorded true stays true after the first ticket merges', t => {
  const { f, run } = branchFixture(t);
  assert.equal(gate(run()), true);
  f.write(STATE, merged);
  assert.equal(gate(run()), true);
});

test('a recorded false stays false after the delivery state is removed', t => {
  const { f, run } = branchFixture(t);
  f.write(STATE, merged);
  assert.equal(gate(run()), false);
  fs.rmSync(path.join(f.root, STATE));
  assert.equal(gate(run()), false);
});

test('a recorded-merge summary with no delivery state gives criterion_gate false', t => {
  const { f, run } = branchFixture(t);
  recordedSummary(f, run);
  assert.equal(gate(run()), false);
});

test('a summary that is not in the recorded form does not count as a merge', t => {
  const { f, run } = branchFixture(t);
  const summary = recordedSummary(f, run);
  const text = fs.readFileSync(summary, 'utf8');
  assert.match(text, /- PR: #5/);
  fs.writeFileSync(summary, text.replace('- PR: #5', '- PR: #5\n- Added by hand.'));
  assert.equal(gate(run()), true);
});

test('a known phase with no evidence gets no field until the delivery state can be read', t => {
  const { f, plan, run, record } = branchFixture(t);
  plan('02');
  record({}, 'feat/widgets');
  const first = run();
  assert.equal(first.status, 0, first.output);
  assert.ok(!('criterion_gate' in first.graph.epics['1']));
  assert.equal(lines2(first, NO_EVIDENCE).length, 1, first.output);
  assert.equal(lines2(first, COMMIT).length, 0, first.output);
  f.write(STATE, '{"T-01-01":');
  assert.ok(!('criterion_gate' in run().graph.epics['1']));
  f.write(STATE, JSON.stringify({ 'T-01-01': { status: 'pr-open' } }));
  const second = run();
  assert.equal(gate(second), true);
  assert.equal(lines2(second, NO_EVIDENCE).length, 0, second.output);
});

test('an unreadable previous view and no evidence give no criterion_gate', t => {
  const { f, run } = branchFixture(t);
  f.write(VIEW, '{"tickets":');
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.ok(!('criterion_gate' in r.graph.epics['1']));
  assert.equal(lines2(r, NO_EVIDENCE).length, 1, r.output);
});

test('a new graph with a merged row gives criterion_gate false', t => {
  const { f, run } = branchFixture(t);
  f.write(STATE, merged);
  const r = run();
  assert.equal(gate(r), false);
  assert.equal(lines2(r, COMMIT).length, 0, r.output);
});

test('a value written into a known phase is announced once as a tracked graph change', t => {
  const { f, run } = branchFixture(t);
  phasePlan(f, 2, 'gears');
  phasePlan(f, 3, 'cogs');
  f.write(VIEW, JSON.stringify({ epics: { 1: { branch: 'feat/widgets' }, 2: { branch: 'feat/gears' } }, tickets: {} }));
  f.write(STATE, merged);
  const first = run();
  assert.equal(first.status, 0, first.output);
  assert.deepEqual([1, 2, 3].map(phase => first.graph.epics[phase].criterion_gate), [false, true, true]);
  const notices = lines2(first, COMMIT);
  assert.equal(notices.length, 1, first.output);
  assert.match(notices[0], /warning: .*phase\(s\) 1, 2\b/);
  assert.match(notices[0], /\.planning\/graph\/tickets\.json.*tickets\.yaml.*changed/);
  const second = run();
  assert.equal(second.status, 0, second.output);
  assert.equal(lines2(second, COMMIT).length, 0, second.output);
});

test('requiring gsd-sync runs nothing', t => {
  const f = fixture(t);
  const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(sync)})`], { cwd: f.root, env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, '');
});

const { CRITERIA_MAX } = require('../../plugins/delivery-pipeline/scripts/code-review-core.cjs');
const planFile = number => `.planning/phases/01-widgets/01-${number}-PLAN.md`;
const criteria = (count, label) => `\n## Acceptance criteria\n${Array.from({ length: count }, (_, i) => `- REQ-1 ${label} ${i + 1}`).join('\n')}\n`;
const body = (plan, number, text) => plan(number, undefined, text);
const UNLISTED = /warning: .*only list items are judged/;

test('a new-rules phase listing exactly the maximum is accepted', t => {
  const { f, plan, run } = branchFixture(t);
  assert.equal(CRITERIA_MAX, 400);
  body(plan, '01', criteria(CRITERIA_MAX - 150, 'first'));
  body(plan, '02', `\n<success_criteria>\n${criteria(150, 'second').split('\n').slice(2).join('\n')}</success_criteria>\n`);
  assert.equal(gate(run()), true);
});

test('one listed criterion over the maximum is refused across two plans', t => {
  const { f, plan, run } = branchFixture(t);
  body(plan, '01', criteria(CRITERIA_MAX - 150, 'first'));
  body(plan, '02', criteria(151, 'second'));
  const r = run();
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /- phase 1 lists 401 acceptance criteria.*at most 400.*split the phase/);
  assert.ok(!fs.existsSync(path.join(f.root, VIEW)));
});

test('text in a criteria section that is not a list item warns once per section and is accepted', t => {
  const { f, plan, run } = branchFixture(t);
  body(plan, '01', '\n## Acceptance criteria\n- REQ-1 one\n### Later checks\n- two\n- three\n');
  body(plan, '02', '\n## Acceptance criteria\n- REQ-1 one\nThe feature works.\nAnd more prose.\n');
  body(plan, '03', '\n<success_criteria>\n- REQ-1 one\n| Case | Result |\n|------|--------|\n</success_criteria>\n');
  const r = run();
  assert.equal(r.status, 0, r.output);
  const found = lines2(r, UNLISTED);
  assert.equal(found.length, 3, r.output);
  for (const [number, quoted] of [['01', '### Later checks'], ['02', 'The feature works.'], ['03', '| Case | Result |']]) {
    const own = found.filter(line => line.includes(planFile(number)));
    assert.equal(own.length, 1, r.output);
    assert.ok(own[0].includes(`"${quoted}"`), own[0]);
  }
});

test('the quoted line is cut to 120 bytes and holds no control characters', t => {
  const { f, plan, run } = branchFixture(t);
  body(plan, '01', `\n## Acceptance criteria\n- REQ-1 one\n\u001b[31m${'é'.repeat(200)}\n`);
  const r = run();
  assert.equal(r.status, 0, r.output);
  const [line] = lines2(r, UNLISTED);
  const quoted = line.match(/"(.*)"/)[1];
  assert.ok(Buffer.byteLength(quoted) <= 120 && Buffer.byteLength(quoted) >= 118, quoted);
  assert.ok(!line.includes('\u001b'));
});

test('wrapped list items and HTML comments give no warning', t => {
  const { f, plan, run } = branchFixture(t);
  body(plan, '01', '\n## Acceptance criteria\n\n<!-- a note\nover two lines -->\n- REQ-1 one\n  continued\n\n## Test strategy\nprose\n');
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.equal(lines2(r, UNLISTED).length, 0, r.output);
});

for (const [name, arrange] of [
  ['false', ({ f }) => f.write(STATE, merged)],
  ['absent', ({ record }) => record({}, 'feat/widgets')],
]) test(`a phase with criterion_gate ${name} gets neither the refusal nor the warning`, t => {
  const fx = branchFixture(t);
  arrange(fx);
  body(fx.plan, '01', `${criteria(CRITERIA_MAX + 1, 'many')}Trailing prose.\n`);
  const r = fx.run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.graph.epics['1'].criterion_gate, name === 'false' ? false : undefined);
  assert.equal(lines2(r, UNLISTED).length, 0, r.output);
});

const roadmap = (f, phases) => f.write('.planning/ROADMAP.md', `# Roadmap: widgets\n\n## Phases\n\n${phases}`);
const listed = (...items) => `\n## Acceptance criteria\n${items.map(item => `- ${item}`).join('\n')}\n`;
const refusals = r => r.output.split('\n').filter(line => line.startsWith('  - '));
const UNLISTED_PLAN = /01-01-PLAN\.md: lists no acceptance criterion — add list items under "## Acceptance criteria"/;

test('a new-rules plan that lists no criterion is refused, and only for that', t => {
  const { plan, run } = branchFixture(t);
  plan('01', undefined, '', 'REQ-1, REQ-2');
  const r = run();
  assert.equal(r.status, 1, r.output);
  assert.equal(refusals(r).length, 1, r.output);
  assert.match(r.output, UNLISTED_PLAN);
});

test('a plan requirement that no criterion cites is refused by name', t => {
  const { plan, run } = branchFixture(t);
  plan('01', undefined, listed('REQ-1 holds.', 'The page loads.'), 'REQ-1, REQ-2');
  const r = run();
  assert.equal(r.status, 1, r.output);
  assert.equal(refusals(r).length, 1, r.output);
  assert.match(r.output, /01-01-PLAN\.md: requirement REQ-2 is cited by no acceptance criterion — add a list item/);
});

test('an id inside a longer token does not cite the requirement', t => {
  const { plan, run } = branchFixture(t);
  plan('01', undefined, listed('REQ-10 holds.', 'XREQ-1 holds.', '1REQ-1 holds.', '_REQ-1 holds.', 'PRE-REQ-1 holds.',
    'REQ-1a holds.', 'REQ-1_old holds.', 'REQ-1-2 holds.', 'éREQ-1 holds.'));
  const r = run();
  assert.equal(r.status, 1, r.output);
  assert.match(r.output, /01-01-PLAN\.md: requirement REQ-1 is cited by no acceptance criterion/);
});

for (const item of ['REQ-1', '(REQ-1) holds.', 'REQ-1: holds.', 'Done, per REQ-1.', 'REQ-2/REQ-1 hold.', '**REQ-1** holds.']) {
  test(`the criterion "${item}" cites REQ-1 as a whole token`, t => {
    const { plan, run } = branchFixture(t);
    plan('01', undefined, listed(item));
    assert.equal(gate(run()), true);
  });
}

test('a ROADMAP phase requirement that no plan carries is refused by name', t => {
  const { f, plan, run } = branchFixture(t);
  roadmap(f, '### Phase 1: Widgets\n**Requirements**: REQ-1, REQ-2, REQ-7\n');
  plan('02', undefined, listed('REQ-2 holds.'), 'REQ-2');
  const r = run();
  assert.equal(r.status, 1, r.output);
  assert.equal(refusals(r).length, 1, r.output);
  assert.match(r.output, /- phase 1: ROADMAP requirement REQ-7 is in no plan — add it to requirements\[\] of a plan/);
  roadmap(f, '### Phase 1: Widgets\n**Requirements**: REQ-1, REQ-2\n');
  assert.equal(gate(run()), true);
});

for (const [name, phases] of [
  ['no ROADMAP', null],
  ['no phase heading', '### Phase 2: Gears\n**Requirements**: REQ-7\n'],
  ['no requirement line before the next phase', '### Phase 1: Widgets\n\n### Phase 2: Gears\n**Requirements**: REQ-7\n'],
  ['no requirement line before an inserted phase', '### Phase 1: Widgets\n\n### Phase 1.1: Gears\n**Requirements**: REQ-7\n'],
  ['no requirement line before the next section', '### Phase 1: Widgets\n\n## Backlog\n\n**Requirements**: REQ-7\n'],
]) test(`${name} leaves nothing to check for the phase`, t => {
  const { f, run } = branchFixture(t);
  if (phases) roadmap(f, phases);
  assert.equal(gate(run()), true);
});

test('a decimal phase is not held to the requirement line of its whole-number phase', t => {
  const { f, run } = branchFixture(t);
  phasePlan(f, '2.5', 'gears');
  roadmap(f, '### Phase 2: Cogs\n**Requirements**: REQ-7\n');
  const r = run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.graph.epics['2.5'].criterion_gate, true);
});

const untraceable = ({ f, plan }) => {
  plan('01', undefined, '');
  plan('02', undefined, listed('The page loads.'), 'REQ-2');
  roadmap(f, '### Phase 1: Widgets\n**Requirements**: REQ-9\n');
};

test('a phase with criterion_gate true gets all three refusals together', t => {
  const fx = branchFixture(t);
  untraceable(fx);
  const r = fx.run();
  assert.equal(r.status, 1, r.output);
  assert.equal(refusals(r).length, 3, r.output);
  assert.match(r.output, UNLISTED_PLAN);
  assert.match(r.output, /01-02-PLAN\.md: requirement REQ-2 is cited by no acceptance criterion/);
  assert.match(r.output, /phase 1: ROADMAP requirement REQ-9 is in no plan/);
});

for (const [name, arrange] of [
  ['false', ({ f }) => f.write(STATE, merged)],
  ['absent', ({ record }) => record({}, 'feat/widgets')],
]) test(`a phase with criterion_gate ${name} gets none of the three refusals`, t => {
  const fx = branchFixture(t);
  arrange(fx);
  untraceable(fx);
  const r = fx.run();
  assert.equal(r.status, 0, r.output);
  assert.equal(r.graph.epics['1'].criterion_gate, name === 'false' ? false : undefined);
});
