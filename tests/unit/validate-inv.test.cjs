'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');

const SCRIPT = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'validate-inv.cjs');
const FILLER = 'Content line that stands for real investigation material. '.repeat(5);

const OPTIONS = [
  '# Options', '',
  '## Option A — Minimal', FILLER, '',
  '## Option B — Balanced', FILLER, '',
  '## Comparison', '| | A | B |', '|---|---|---|', '| Tickets | 1 | 4 |', '',
  '## Sufficiency check', 'Minimal is sufficient: no — Must 2 fails because the hint is not shown.', '',
].join('\n');

const DECISIONS = (level, why) => [
  '# Decisions', '',
  '## Build the balanced level',
  `**Architecture level:** ${level}`,
  ...(why === undefined ? [] : [`**Why not smaller:** ${why}`]),
  FILLER, '',
].join('\n');

function invDir(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-inv-'));
  const files = {
    'PROBLEM.md': `---\nstatus: open\n---\n# Problem\n${FILLER}\n`,
    'RESEARCH.md': `# Research\n${FILLER}\n`,
    'OPTIONS.md': OPTIONS,
    'RISKS.md': `# Risks\n${FILLER}\n`,
    'OPEN-QUESTIONS.md': '# Open questions\n- [x] answered → DECISIONS.md\n',
    'DECISIONS.md': DECISIONS('balanced', 'Must 2 fails at minimal.'),
    ...overrides,
  };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

function run(dir) {
  const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

suite('validate-inv architecture levels');

test('a complete ladder with a justified level passes', () => {
  const r = run(invDir());
  assert.strictEqual(r.status, 0, r.out);
});

test('minimal needs no justification', () => {
  const r = run(invDir({ 'DECISIONS.md': DECISIONS('minimal') }));
  assert.strictEqual(r.status, 0, r.out);
});

test('options without a Minimal option refuse', () => {
  const r = run(invDir({ 'OPTIONS.md': OPTIONS.replace('Option A — Minimal', 'Option A — Library') }));
  assert.strictEqual(r.status, 1);
  assert.ok(r.out.includes('no Minimal option'), r.out);
});

test('an unfilled sufficiency check refuses', () => {
  const stub = OPTIONS.replace(/## Sufficiency check\n[^\n]*\n/, '## Sufficiency check\n<!-- fill me -->\n');
  const r = run(invDir({ 'OPTIONS.md': stub }));
  assert.strictEqual(r.status, 1);
  assert.ok(r.out.includes('Sufficiency check'), r.out);
});

test('decisions without a level refuse', () => {
  const r = run(invDir({ 'DECISIONS.md': `# Decisions\n\n## Something\n${FILLER}\n` }));
  assert.strictEqual(r.status, 1);
  assert.ok(r.out.includes('Architecture level'), r.out);
});

test('a level above minimal without a reason refuses', () => {
  for (const why of [undefined, '', 'n/a']) {
    const r = run(invDir({ 'DECISIONS.md': DECISIONS('full', why) }));
    assert.strictEqual(r.status, 1, `why=${JSON.stringify(why)}`);
    assert.ok(r.out.includes('Why not smaller'), r.out);
  }
});

done();
