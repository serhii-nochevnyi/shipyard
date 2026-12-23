'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline');
const flat = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\s+/g, ' ');
const sentences = (text) => text.split(/(?<=\.)\s+(?=[A-Z0-9])/);

for (const rel of ['references/arch-review.md', 'references/integrator.md']) {
  test(`${rel} makes an untraced mechanism a blocker`, () => {
    const text = flat(rel);
    const hit = sentences(text).filter((s) => s.includes('untraced-mechanism'));
    assert.ok(hit.length > 0, 'untraced-mechanism label missing');
    const joined = hit.join(' ');
    for (const noun of ['module', 'state file', 'command', 'config key', 'contract']) {
      assert.ok(joined.includes(noun), `missing noun ${noun}`);
    }
    assert.ok(text.includes('no requirement and no ADR decision names'));
  });

  test(`${rel} keeps other complexity remarks non-blocking`, () => {
    const text = flat(rel);
    const other = sentences(text).filter((s) => /other (remark about )?complexity remark|Any other (remark about )?complexity/.test(s));
    assert.ok(other.some((s) => s.includes('blocking: false')));
  });
}

test('decompose Gate 2 names the label', () => {
  assert.ok(flat('commands/decompose.md').includes('untraced-mechanism'));
});

test('arch-review keeps its pinned verification text', () => {
  const text = flat('references/arch-review.md');
  assert.ok(text.includes('unverified checkable claim as a `violation`'));
  assert.ok(text.includes('missing command:'));
  assert.ok(text.includes('## Verification contract'));
});
