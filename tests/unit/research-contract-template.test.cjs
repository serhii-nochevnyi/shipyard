'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const dir = path.join(root, 'plugins/delivery-pipeline/templates/inv');
const file = path.join(dir, 'RESEARCH-CONTRACT.md');
const read = () => fs.readFileSync(file, 'utf8');

test('template exists, is small and has the required sections', () => {
  assert.ok(fs.existsSync(file));
  const text = read();
  assert.ok(Buffer.byteLength(text) <= 4096);
  assert.ok(text.startsWith('# Research contract\n'));
  for (const h of ['## Items and evidence', '## Questions per line', '## Boundaries']) {
    assert.ok(text.split('\n').includes(h), h);
  }
  for (const l of ['system-state', 'alternatives', 'constraints', 'risks']) {
    assert.ok(text.split('\n').some((x) => x.startsWith(`- **${l}:**`)), l);
  }
  assert.ok(text.includes('read-only'));
});

test('template leaks no internal identifier or local path', () => {
  const text = read();
  assert.doesNotMatch(text, /\b(?:T-\d+-\d+|ADR-\d+|INV-\d+|REQ-\d+|D-\d+|P-\d+)\b/);
  assert.doesNotMatch(text, /\/(?:Users|Volumes|home)\//);
});

test('the three files the research builder requires have templates', () => {
  for (const n of ['PROBLEM.md', 'RESEARCH-CONTRACT.md', 'DECISIONS.md']) {
    assert.ok(fs.existsSync(path.join(dir, n)), n);
  }
});

test('investigate step 1 tells the agent to fill the contract', () => {
  const doc = fs.readFileSync(path.join(root, 'plugins/delivery-pipeline/commands/investigate.md'), 'utf8');
  const a = doc.indexOf('## Step 1 — Start a new INV');
  const b = doc.indexOf('## Step 2 — Iterative dialogue (the main resume mode)');
  const step = doc.slice(a, b);
  assert.ok(step.includes('copying ALL templates'));
  const p = step.indexOf('Fill in PROBLEM.md.');
  const c = step.indexOf('Fill in RESEARCH-CONTRACT.md');
  assert.ok(p >= 0 && c > p);
});
