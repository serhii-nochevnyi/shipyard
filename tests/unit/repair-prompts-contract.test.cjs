'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const repositoryRoot = path.resolve(__dirname, '../..');
const deliverPath = path.join(repositoryRoot, 'plugins/delivery-pipeline/commands/deliver.md');
const deliver = fs.readFileSync(deliverPath, 'utf8').replace(/\s+/g, ' ');
const step5 = deliver.slice(deliver.indexOf('## Step 5'));

suite('deliver prompt: phase review repair route');

test('the repair command line carries both findings options', () => {
  const line = 'phase-code-review.cjs repair <phase-directory> --phase <N> --pr <integration-pr> --graph <project-root>/.planning/graph';
  const at = deliver.indexOf(line);
  assert.ok(at >= 0, 'repair command line missing');
  const tail = deliver.slice(at, at + 400);
  assert.ok(tail.includes('--integrator-findings <integrator-findings-file>'));
  assert.ok(tail.includes('--arch-findings <arch-findings-file>'));
});

test('both findings files come from a sealed read', () => {
  const lines = deliver.split('role-artifact.cjs read').slice(1);
  const integrator = lines.some((l) => l.slice(0, 600).includes('--role integrator') && l.slice(0, 600).includes('--findings-out <integrator-findings-file>'));
  const arch = lines.some((l) => l.slice(0, 600).includes('--role arch-review') && l.slice(0, 600).includes('--findings-out <arch-findings-file>'));
  assert.ok(integrator, 'integrator sealed read with --findings-out missing');
  assert.ok(arch, 'arch-review sealed read with --findings-out missing');
});

test('step 5 runs the repair between the last review and the readiness gate', () => {
  const order = ['build code-review', 'build arch-review', 'phase-code-review.cjs repair', 'phase-code-review.cjs gate'];
  let from = 0;
  for (const needle of order) {
    const at = step5.indexOf(needle, from);
    assert.ok(at >= 0, `${needle} missing or out of order`);
    from = at + needle.length;
  }
});

test('the operator-facing phrases and pinned finale text stay', () => {
  for (const phrase of [
    'without a human approval',
    'epic_membership_fixed',
    'stop for the operator',
    'fix tickets as new plans in the same phase',
    'Restore the epic worktree (every integrator outcome)',
    'phase-code-review.cjs fix-tickets',
  ]) assert.ok(deliver.includes(phrase), `missing: ${phrase}`);
});

test('the old decompose route and hand-copied findings are gone', () => {
  assert.ok(!deliver.includes('into decompose Step 4 and the next delivery loop'));
  assert.ok(!deliver.includes('copy the `fix-ticket` findings out of the validated artifact with `role-artifact.cjs read`. Those findings come'));
});

test('no ticket, decision or requirement id leaks into the prompt', () => {
  assert.ok(!/\b(?:T-58-\d{2}|ADR-040|REQ-2[3-5]\d)\b/.test(deliver));
});

done();
