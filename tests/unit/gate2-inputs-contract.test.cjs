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
