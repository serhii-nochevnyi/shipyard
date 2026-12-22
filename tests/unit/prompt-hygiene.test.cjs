'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline');

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

const files = [
  ...walk(path.join(root, 'commands'), []),
  ...walk(path.join(root, 'references'), []),
  ...walk(path.join(root, 'skills'), []).filter((f) => path.basename(f) === 'SKILL.md'),
];
const read = (f) => fs.readFileSync(f, 'utf8');
const rel = (f) => path.relative(root, f);
const deliverPath = path.join(root, 'commands', 'deliver.md');
const skillPath = path.join(root, 'skills', 'delivery-rules', 'SKILL.md');
const archPath = path.join(root, 'references', 'arch-review.md');

test('the architecture-review heading lives only in references/arch-review.md', () => {
  const re = /^## Architecture review follows the live PR target$/gm;
  for (const f of files) {
    const n = (read(f).match(re) || []).length;
    assert.strictEqual(n, f === archPath ? 1 : 0, rel(f));
  }
});

test('no runtime prompt carries project history', () => {
  for (const f of files) {
    const text = read(f);
    assert.ok(!text.includes('T-47-'), `${rel(f)} names T-47-`);
    assert.ok(!text.includes('R8 INCOMPLETE'), `${rel(f)} names R8 INCOMPLETE`);
  }
});

test('deliver.md tells the orchestrator to re-read its step near the top', () => {
  const head = read(deliverPath).split('\n').slice(0, 30).join(' ');
  assert.ok(head.includes('re-read'), 'missing re-read');
  assert.ok(head.includes('current step'), 'missing current step');
});

test('the one commit rule stays', () => {
  for (const f of [deliverPath, skillPath]) {
    assert.ok(read(f).includes('leave changes uncommitted'), rel(f));
  }
});

test('deliver.md keeps the phase-review command block and the report paragraph', () => {
  const text = read(deliverPath);
  const top = text.slice(0, text.indexOf('## Principle')).replace(/\s+/g, ' ');
  assert.ok(top.includes('deliver-dispatch.cjs build arch-review <phase-directory>'));
  assert.ok(top.includes('applies to the whole project until it is set back to'));
});
