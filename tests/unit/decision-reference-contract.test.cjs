'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const root = path.resolve(__dirname, '../..');
const dir = path.join(root, 'plugins/delivery-pipeline/references');
const { fixDecision } = require(path.join(root, 'plugins/delivery-pipeline/scripts/code-review-core.cjs'));
const raw = (n) => fs.readFileSync(path.join(dir, n), 'utf8');
const flat = (n) => raw(n).replace(/\s+/g, ' ');
const LEAVE = 'Leaving `decision` out means `unsure`';

function jsonBlock(name, marker) {
  const blocks = [...raw(name).matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  const hit = blocks.find((b) => b.includes(marker));
  assert.ok(hit, `${name}: json block with ${marker}`);
  return JSON.parse(hit);
}

function checkExample(fix) {
  assert.ok(fix && Array.isArray(fix.files) && fix.files.length > 0, 'fix_ticket has files');
  assert.ok(fixDecision(fix.decision) !== null, 'decision is valid');
}

suite('reviewer references: fix decision');

test('code-review.md states the decision field', () => {
  const t = flat('code-review.md');
  for (const p of ['## Fix decision', '{ "touches": [{ "adr": "ADR-014", "label": "R-4" }], "changes": "none" }', 'at most 16 entries', LEAVE, 'drops a malformed one', '| `adr_refs` |', '| `adr_labels` |']) {
    assert.ok(t.includes(p), p);
  }
});

test('integrator.md states the decision field', () => {
  const t = flat('integrator.md');
  for (const p of [LEAVE, 'at most 16 entries', 'refuses a result whose `decision` is malformed', '`title`, `scope`, `files`, `depends_on` and `decision`']) {
    assert.ok(t.includes(p), p);
  }
});

test('arch-review.md states the violation rule', () => {
  const t = flat('arch-review.md');
  for (const p of ['a `violation` may carry a `fix_ticket`', 'it never carries a `fix_ticket`', 'An `adr-outdated` finding that carries `fix_ticket` is refused as `INVALID_RESULT`', LEAVE, '## Verification contract', 'unverified checkable claim as a `violation`', 'missing command:']) {
    assert.ok(t.includes(p), p);
  }
});

test('the examples are valid by fixDecision', () => {
  checkExample(jsonBlock('code-review.md', '"id": "CR-01"').findings[0].fix_ticket);
  checkExample(jsonBlock('integrator.md', '"type": "fix-ticket"').findings.find((f) => f.type === 'fix-ticket').fix_ticket);
  checkExample(jsonBlock('arch-review.md', '"type": "violation"').findings.find((f) => f.type === 'violation').fix_ticket);
});

test('no reference carries a ticket, ADR-040 or requirement id', () => {
  for (const n of ['code-review.md', 'integrator.md', 'arch-review.md']) {
    assert.ok(!/\b(?:T-58-\d{2}|ADR-040|REQ-2[3-5]\d)\b/.test(raw(n)), n);
  }
});

done();
