'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const { CLAUDE_MODEL_ALIASES } = require(path.join(root, 'plugins/delivery-pipeline/scripts/runtime-adapters.cjs'));
const { POLICY_VERSION } = require(path.join(root, 'plugins/delivery-pipeline/scripts/model-policy.cjs'));

const FILES = [
  'CLAUDE.md',
  'README.md',
  'docs/gsd_multilevel_delivery_pipeline.md',
  'plugins/delivery-pipeline/commands/deliver.md',
];

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

for (const rel of FILES) {
  test(`${rel} names the exported Claude ids`, () => {
    const text = read(rel);
    assert.ok(text.includes(CLAUDE_MODEL_ALIASES.sonnet), `${rel} must name ${CLAUDE_MODEL_ALIASES.sonnet}`);
    assert.ok(text.includes(CLAUDE_MODEL_ALIASES.opus), `${rel} must name ${CLAUDE_MODEL_ALIASES.opus}`);
    assert.doesNotMatch(text, /claude-(sonnet|opus)-5-5/, `${rel} names a retired Claude id`);
  });
}

test('CLAUDE.md names the active policy version and retires older ones only in a not-recognized sentence', () => {
  const text = read('CLAUDE.md');
  assert.ok(text.includes(`\`${POLICY_VERSION}\``), `CLAUDE.md must name ${POLICY_VERSION}`);
  const number = Number(POLICY_VERSION.split('.v')[1]);
  const retired = [];
  for (let n = 1; n < number; n += 1) retired.push(`adr-014.v${n}`);
  for (const old of retired) {
    const token = new RegExp(`${old.replace(/\./g, '\\.')}(?![0-9A-Za-z])`);
    for (const line of text.split('\n')) {
      if (!token.test(line)) continue;
      assert.match(line, /not recognized/, `${old} may appear only in a sentence saying it is not recognized`);
    }
  }
  assert.doesNotMatch(text, /ADR-014 v9\b/, 'heading must name the active version');
});
