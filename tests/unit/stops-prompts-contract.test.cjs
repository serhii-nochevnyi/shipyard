'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const repositoryRoot = path.resolve(__dirname, '../..');
const deliverPath = path.join(repositoryRoot, 'plugins/delivery-pipeline/commands/deliver.md');
const raw = fs.readFileSync(deliverPath, 'utf8');
const deliver = raw.replace(/\s+/g, ' ');
const loopBack = deliver.slice(deliver.indexOf('**Loop-back to the fixpoint'), deliver.indexOf('## Step 5'));

suite('deliver prompt: scope extension, shared failures, epic CI and run scope');

test('scope refusal names the extend command and its limits', () => {
  assert.ok(deliver.includes('scope-gate.cjs extend <T> --worktree <worktree> --base <state[T].base> --graph <project-root>/.planning/graph'));
  assert.ok(deliver.includes('up to three exact files'));
  assert.ok(deliver.includes('a decision, never a retry'));
  assert.ok(!deliver.includes('revert the stray edit and escalate, or re-plan with the path declared'));
});

test('claude loop records the cause before any fixer', () => {
  const a1 = deliver.indexOf('a1. gh run view');
  const a1b = deliver.indexOf('a1b.');
  const a2 = deliver.indexOf('a2. failure-signature.cjs verdict');
  assert.ok(a1 >= 0 && a1b > a1 && a2 > a1b, 'a1, a1b, a2 order');
  const between = deliver.slice(a1b, a2);
  assert.ok(between.includes('failure-signature.cjs cause <T> --signature <sig> --head <head sha> --file <file> --error-class <error_class> --json'));
  const after = deliver.slice(a1b);
  assert.ok(after.includes('shared: true'));
  assert.ok(after.includes('do NOT CHARGE THE ATTEMPT'));
  assert.ok(deliver.includes("the hold ends when that ticket merges or this ticket's head changes"));
});

test('codex treats shared_cause as a hold', () => {
  assert.ok(deliver.includes('Treat `unknown_signature`, `already_observed`, `shared_cause`'));
});

test('a shared failure is held only behind a live repair', () => {
  const a1b = deliver.indexOf('a1b.');
  const a2 = deliver.indexOf('a2. failure-signature.cjs verdict');
  const between = deliver.slice(a1b, a2);
  for (const phrase of ['not merged and not parked', '`--parked <T,T>`', '`shared: false` with reason `no_live_repair`', 'takes the verdict ladder below']) {
    assert.ok(between.includes(phrase), phrase);
  }
  assert.ok(deliver.slice(a1b).includes('It also ends when that ticket is parked'));
  const codexAt = deliver.indexOf('Treat `unknown_signature`');
  const codexEnd = deliver.indexOf('Use the returned verified receipt');
  assert.ok(codexAt >= 0 && codexEnd > codexAt);
  const codex = deliver.slice(codexAt, codexEnd);
  for (const phrase of ['only while that repair exists, is not merged and is not parked', 'runs the ordinary repair and charges the attempt', 'escalation-record.cjs mark']) {
    assert.ok(codex.includes(phrase), phrase);
  }
  for (const phrase of ['holds nothing', 'charges the attempt and escalates at the budget']) {
    assert.ok(loopBack.includes(phrase), phrase);
  }
  for (const phrase of [
    'failure-signature.cjs cause <T> --signature <sig> --head <head sha> --file <file> --error-class <error_class> --json',
    'shared: true',
    'do NOT CHARGE THE ATTEMPT',
    "the hold ends when that ticket merges or this ticket's head changes",
    'Treat `unknown_signature`, `already_observed`, `shared_cause`',
  ]) {
    assert.ok(deliver.includes(phrase), phrase);
  }
});

test('loop-back opens one repair ticket per cause', () => {
  const cmd = 'phase-repair.cjs ci-causes <phase-directory> --phase <N> --graph <project-root>/.planning/graph';
  const at = loopBack.indexOf(cmd);
  assert.ok(at >= 0, 'ci-causes command missing');
  assert.ok(loopBack.indexOf('state-sync.cjs') < at);
  for (const phrase of ['one repair ticket per cause', 'max_attempts', 'attempts_exhausted', 'epic_ci_unreadable', 'lock file or CI configuration', 'CI_UNVERIFIED']) {
    assert.ok(loopBack.includes(phrase), phrase);
  }
});

test('an admitted repair ticket joins the run list', () => {
  const rule = deliver.slice(deliver.indexOf('**Run list.**'), deliver.indexOf('A chosen blocked ticket'));
  for (const phrase of ['phase-repair.cjs ci-causes', 'phase-code-review.cjs repair', '--pdf-review-report',
    'as soon as it is printed', 'filtered from the board', 'onto the board by itself']) {
    assert.ok(rule.includes(phrase), phrase);
  }
  assert.ok(loopBack.includes('on an ordinary run and are ordinary new work'));
});

test('work outside the run is filtered, never parked', () => {
  assert.ok(deliver.includes('filtered, never parked'));
  assert.ok(deliver.includes('Outside this run:'));
  assert.ok(deliver.includes('outside this run:'));
  assert.ok(!deliver.includes('If work must NOT be taken, park it — do not leave it listed.'));
  assert.ok(deliver.includes('escalation-record.cjs mark'));
  assert.ok(deliver.includes('drift-record.cjs mark'));
});

test('the run scope flag rides every unbound state-sync call', () => {
  const flagged = deliver.split('state-sync.cjs --graph "$GRAPH" --scope "$RUN_TICKETS"').length - 1;
  assert.ok(flagged >= 3, `flagged calls: ${flagged}`);
  assert.ok(deliver.includes('RUN_TICKETS'));
  assert.ok(deliver.includes('everything reachable') && deliver.includes('passes no --scope'));
  const lines = raw.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('node "$SCRIPTS/state-sync.cjs"'));
  assert.ok(lines.length >= 1);
  for (const line of lines) {
    assert.ok(line.includes('--epic-binding'), line);
    assert.ok(!line.includes('--scope'), line);
  }
});

test('no ticket, decision or requirement id leaks into the prompt', () => {
  assert.ok(!/\b(?:T-58-\d{2}|ADR-040|REQ-2[3-5]\d)\b/.test(deliver));
});

done();
