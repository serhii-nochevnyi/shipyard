'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8').replace(/\s+/g, ' ');

const CONSENT = 'except the one run the delivery conveyor makes on an epic pull request';

test('deliver.md sends the loop through pdf-review-owed and names every stop and step', () => {
  const flat = read('commands', 'deliver.md');
  for (const needle of [
    'pdf-review-owed', 'unavailable_runtime', 'pdf_review_degraded', 'pdf_review_revmux_missing',
    'pdf_review_tree_dirty', 'pdf_review_branch_not_at_head', 'prefs.js get', 'exit 3',
    'decisions.json', 'declined', 'no_action', 'repaired separately', '--pdf-review-report',
    "source: 'pdf-review'", 'Partial review —', 'pdf-review is not run again',
  ]) assert.ok(flat.includes(needle), `deliver.md must contain: ${needle}`);
  assert.ok(!flat.includes('never pdf-review without consent'));
});

test('deliver.md starts pdf-review only after the internal reviews pass', () => {
  const flat = read('commands', 'deliver.md');
  assert.match(flat, /only after the code review, integration review and architecture review of the epic pull request pass/);
});

test('the delivery rules skill and both runtime policies state the standing consent limit', () => {
  assert.ok(read('skills', 'delivery-rules', 'SKILL.md').includes(CONSENT));
  assert.ok(read('scripts', 'auto-route.cjs').replace(/'\s*,\s*'/g, '').includes(CONSENT));
});
