'use strict';
const fs = require('fs');
const path = require('path');
const { suite, test, done, assert } = require(path.join(__dirname, 'assert-harness.cjs'));
const { NEUTRAL_DELIVERY_RULES_HINT, check } = require('../../plugins/delivery-pipeline/scripts/pr-hygiene.cjs');

const ROOT = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function executorPrompt(extra) {
  const src = fs.readFileSync(path.join(ROOT, 'workflows', 'executors.mjs'), 'utf8')
    .replace(/^export const meta/m, 'const meta');
  const fn = new AsyncFunction('agent', 'parallel', 'phase', 'log', 'args', '__createClaudeWorkflowDispatch', src);
  const prompts = [];
  const factory = (options) => {
    prompts.push(options.prompt);
    return Promise.reject(new Error('captured'));
  };
  const ticket = { id: 'T-99-01', planPath: '/p/99-01-PLAN.md', branch: 'ticket/T-99-01', prBase: 'epic/99', worktreePath: '/w/T-99-01', model: 'sonnet', effort: 'medium' };
  await fn(async () => ({}), async (thunks) => Promise.all(thunks.map((f) => f())), () => {}, () => {}, { tickets: [ticket], ...extra }, factory);
  assert.strictEqual(prompts.length, 1);
  return prompts[0];
}

suite('commit rule contract');

test('executor prompt never tells the executor to commit, with or without hostFinalizesCommit', async () => {
  for (const extra of [{ hostFinalizesCommit: true }, {}]) {
    const prompt = await executorPrompt(extra);
    assert.ok(prompt.includes('Do not commit.'), 'step 5 must say Do not commit.');
    assert.ok(!/Commit atomically/i.test(prompt), 'prompt must not say Commit atomically');
  }
});

test('default rules hint says the host commits', async () => {
  const prompt = await executorPrompt({});
  assert.ok(prompt.includes('host commits'));
  assert.ok(!/commit atomically/i.test(prompt));
});

test('neutral hint says the host commits and passes hygiene', () => {
  assert.ok(/host commits/.test(NEUTRAL_DELIVERY_RULES_HINT));
  assert.ok(!/commit with/.test(NEUTRAL_DELIVERY_RULES_HINT));
  const result = check({ body: NEUTRAL_DELIVERY_RULES_HINT });
  assert.deepStrictEqual(result.violations.filter((v) => v.field === 'body'), []);
});

test('deliver.md and delivery-rules skill give no commit instruction', () => {
  for (const rel of ['commands/deliver.md', 'skills/delivery-rules/SKILL.md']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/commit\s+atomically/i.test(text), `${rel} must not say commit atomically`);
    assert.ok(/leave changes uncommitted/.test(text), `${rel} must say leave changes uncommitted`);
  }
});

done();
