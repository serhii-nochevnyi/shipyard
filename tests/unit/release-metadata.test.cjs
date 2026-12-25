'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const plugin = JSON.parse(read('plugins/delivery-pipeline/.claude-plugin/plugin.json'));
const capability = JSON.parse(read('capabilities/delivery-pipeline/capability.json'));
const notesPath = `docs/releases/v${plugin.version}.md`;

test('plugin and capability share one plain version', () => {
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/);
  assert.equal(plugin.version, capability.version);
});

test('release notes exist for the version with the required sections', () => {
  assert.ok(fs.existsSync(path.join(root, notesPath)));
  const notes = read(notesPath);
  assert.equal(notes.split('\n')[0], `# v${plugin.version}`);
  for (const h of ['## Added', '## Changed', '## Known limits', '## Validation']) {
    assert.ok(notes.includes(h), h);
  }
});

test('the version is the newest plain-version release note', () => {
  const versions = fs.readdirSync(path.join(root, 'docs/releases'))
    .map((n) => /^v(\d+)\.(\d+)\.(\d+)\.md$/.exec(n))
    .filter(Boolean)
    .map((m) => m.slice(1).map(Number));
  versions.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  assert.equal(versions[versions.length - 1].join('.'), plugin.version);
});

test('release notes name no internal identifier', () => {
  assert.doesNotMatch(read(notesPath), /\b(?:T-\d+-\d+|REQ-\d+|D-\d+|P-\d+|ADR-\d+|INV-\d+)\b/);
});

test('plugin description promises phase-level review, not bot re-review', () => {
  assert.doesNotMatch(plugin.description, /CodeRabbit/);
  assert.doesNotMatch(plugin.description, /Copilot/);
  assert.ok(plugin.description.includes('phase-level code, integration and architecture review'));
});

test('protocol document asks no reviewer bot and places pdf-review on the epic', () => {
  const doc = read('docs/gsd_multilevel_delivery_pipeline.md').replace(/\s+/g, ' ');
  for (const re of [/coderabbit/i, /copilot/i, /re-?init/i, /requested_reviewers/i]) {
    assert.doesNotMatch(doc, re);
  }
  for (const s of [
    'requests no reviewer bot',
    "only when a person's account wrote it",
    "runs pdf-review only once per epic, on the epic pull request, under the user's standing permission",
    'pdf-review runs once, on the epic pull request',
    'Review and fix loop (phase code, integration and architecture review)',
    'No reviewer bot is asked to review a push.',
  ]) {
    const count = doc.split(s).length - 1;
    assert.ok(s.startsWith('only when') ? count >= 1 : count === 1, s);
  }
  assert.ok(!doc.includes("without the user's explicit permission"));
  assert.ok(!doc.includes('engagement'));
});
