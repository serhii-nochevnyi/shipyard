'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const repositoryRoot = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(repositoryRoot, relative), 'utf8');
const flat = text => text.replace(/\s+/g, ' ');
const rawDeliver = read('plugins/delivery-pipeline/commands/deliver.md');
const deliver = flat(rawDeliver);
const reference = flat(read('plugins/delivery-pipeline/references/code-review.md'));
const pipelineDoc = flat(read('docs/gsd_multilevel_delivery_pipeline.md'));
const opening = deliver.slice(0, deliver.indexOf('## Principle'));
const beforeStep5 = deliver.slice(0, deliver.indexOf('## Step 5'));
const step5 = deliver.slice(deliver.indexOf('## Step 5'), deliver.indexOf('## Rules'));

suite('review cascade: prompt, reference and doc contract');

test('the opening states the same-head batch, spend, ceiling and operator exits', () => {
  for (const text of ['judge the same head',
    'only a `needs-fix` verdict of a final review spends one of the three rounds',
    'at most eight complete final reviews', 'two incomplete reviews of one head']) {
    assert.ok(opening.includes(text), `opening is missing: ${text}`);
  }
  assert.match(opening, /delivery_pipeline.code_review[\s\S]*report[\s\S]*whole project/);
});

test('the after-merge steps describe the portion review and the unbound epic PR', () => {
  for (const text of ['phase-code-review.cjs portion-owed', 'never blocks a ticket merge',
    'epic-branch.sh pr "$EPIC" --graph "$GRAPH" --phase "$PHASE"']) {
    assert.ok(beforeStep5.includes(text), `before Step 5 is missing: ${text}`);
  }
  assert.ok(deliver.includes('epic-branch.sh ready "$EPIC" --graph "$GRAPH" --phase "$PHASE" --pr "$PR" --head "$REVIEWED_HEAD"'));
});

test('Step 5 launches the three reviews on one head, in order, with one readiness gate', () => {
  for (const text of ["none waits for another's verdict", 'Do not refresh the epic while they run']) {
    assert.ok(step5.includes(text), `Step 5 is missing: ${text}`);
  }
  let previous = -1;
  for (const token of ['build code-review', "role: 'integrator'", 'build arch-review', 'gate-trailer.cjs verify', 'phase-code-review.cjs gate']) {
    const index = step5.indexOf(token);
    assert.ok(index > previous, `${token} must follow the prior step`); previous = index;
  }
  assert.strictEqual(step5.split('phase-code-review.cjs gate').length - 1, 1);
});

test('removed behaviour is gone from the prompt', () => {
  for (const old of ['Code review prelaunch gate', 'Reviews run once on the final head', 'only in rounds 1 and 2']) {
    assert.ok(!deliver.includes(old), `stale text: ${old}`);
  }
});

test('the pipeline doc and the reference carry the new rules', () => {
  for (const text of ['judge the same head', 'eight complete final reviews', 'portion']) {
    assert.ok(pipelineDoc.includes(text), `doc is missing: ${text}`);
  }
  assert.ok(!pipelineDoc.includes('repair tickets are proposed only in rounds 1'));
  assert.ok(reference.includes('| `review_round` | Integer 1 through 32: the position of this review in the delta lineage; it is not the count of rounds spent, read `review_slot` for that |'));
  assert.ok(!reference.includes('Integer 1 through 5; a round above 3'));
});

test('no internal identifier appears in the edited prompts', () => {
  for (const [name, text] of [['deliver.md', rawDeliver], ['code-review.md', reference], ['pipeline doc', pipelineDoc]]) {
    assert.ok(!/\b(?:T-58-\d{2}|ADR-040|REQ-2[3-5]\d)\b/.test(text), `${name} names an internal identifier`);
  }
});

done();
