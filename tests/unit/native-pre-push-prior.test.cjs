'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { run } = require('../../plugins/delivery-pipeline/scripts/native-pre-push.cjs');

const ZERO = '0'.repeat(40);

function repoWithPrior(t, body) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-prior-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const hooks = path.join(root, 'prior-hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-push'), body, { mode: 0o755 });
  return { root, config: { previousHooksPath: hooks } };
}

function deletionInput(lines) {
  return Buffer.from(Array.from({ length: lines }, (_, i) => `refs/heads/gone-${i} ${ZERO} refs/heads/gone-${i} ${ZERO}`).join('\n') + '\n');
}

function inside(root, fn) {
  const previous = process.cwd();
  process.chdir(root);
  try { return fn(); } finally { process.chdir(previous); }
}

test('a prior hook that exits without reading a large ref input does not fail the push', (t) => {
  const { root, config } = repoWithPrior(t, '#!/bin/sh\nexit 0\n');
  const status = inside(root, () => run(deletionInput(20000), ['origin', 'url'], config));
  assert.equal(status, 0);
});

test('a prior hook that vetoes without reading its input still blocks with its own status', (t) => {
  const { root, config } = repoWithPrior(t, '#!/bin/sh\nexit 23\n');
  const status = inside(root, () => run(deletionInput(20000), ['origin', 'url'], config));
  assert.equal(status, 23);
});
