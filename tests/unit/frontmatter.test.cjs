'use strict';

// Frontmatter parser contract. Gate 2 reads plan frontmatter produced by
// gsd-planner, by the import path and by hand — so the parser must either
// represent a construct correctly or report an error, NEVER half-parse it.

const path = require('path');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { parseFrontmatter, stripComment, planSection, planAcceptanceCriteria, planAcceptanceCriteriaLines, planUnlistedCriteriaText } =
  require(path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'frontmatter.cjs'));

const fm = (body) => parseFrontmatter(`---\n${body}\n---\n\n# Body\n`);

suite('stripComment');

test('strips a trailing comment after whitespace', () => {
  assert.strictEqual(stripComment('[a, b]   # note').trim(), '[a, b]');
});

test('keeps a # that is inside a double-quoted scalar', () => {
  assert.strictEqual(stripComment('"fixes #42"'), '"fixes #42"');
});

test('keeps a # that is inside a single-quoted scalar', () => {
  assert.strictEqual(stripComment("'issue #7 here'"), "'issue #7 here'");
});

test('keeps a # glued to a word (URL fragment)', () => {
  assert.strictEqual(stripComment('http://x/y#frag'), 'http://x/y#frag');
});

suite('parseFrontmatter — the regression that voided Gate 2');

test('a trailing comment does NOT leak into the last flow-list entry', () => {
  const { data, errors } = fm('files_modified: [src/a.ts, src/b.ts]   # what it touches');
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(data.files_modified, ['src/a.ts', 'src/b.ts']);
});

test('a trailing comment does not turn an int into a string', () => {
  const { data } = fm('wave: 2      # 1 + max(dep wave)');
  assert.strictEqual(data.wave, 2);
});

suite('parseFrontmatter — scalars');

test('quoted title containing a colon survives', () => {
  const { data } = fm('title: "Add API endpoint (v2): auth"');
  assert.strictEqual(data.title, 'Add API endpoint (v2): auth');
});

test('booleans, null and numbers are typed; quoted digits stay strings', () => {
  const { data } = fm(['a: true', 'b: false', 'c: null', 'd: ~', 'e: 42', 'f: -1.5', 'g: "07"'].join('\n'));
  assert.strictEqual(data.a, true);
  assert.strictEqual(data.b, false);
  assert.strictEqual(data.c, null);
  assert.strictEqual(data.d, null);
  assert.strictEqual(data.e, 42);
  assert.strictEqual(data.f, -1.5);
  assert.strictEqual(data.g, '07');
});

test('a glob with commas inside quotes stays one entry', () => {
  const { data } = fm('files_modified: ["src/{a,b}/*.ts", src/c.ts]');
  assert.deepStrictEqual(data.files_modified, ['src/{a,b}/*.ts', 'src/c.ts']);
});

suite('parseFrontmatter — structure');

test('nested map (the delivery block)', () => {
  const { data, errors } = fm([
    'phase: 01',
    'delivery:',
    '  ticket: T-01-02',
    '  risk: high',
    '  human_checkpoint: true',
    'type: implementation',
  ].join('\n'));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(data.delivery, { ticket: 'T-01-02', risk: 'high', human_checkpoint: true });
  assert.strictEqual(data.type, 'implementation');
});

test('block sequence indented under its key', () => {
  const { data } = fm(['depends_on:', '  - T-01-01', '  - T-01-02'].join('\n'));
  assert.deepStrictEqual(data.depends_on, ['T-01-01', 'T-01-02']);
});

test('block sequence at the PARENT indent (also valid YAML)', () => {
  const { data } = fm(['depends_on:', '- T-01-01', '- T-01-02', 'type: implementation'].join('\n'));
  assert.deepStrictEqual(data.depends_on, ['T-01-01', 'T-01-02']);
  assert.strictEqual(data.type, 'implementation');
});

test('sequence of maps (what used to hard-exit the validator)', () => {
  const { data, errors } = fm([
    'tasks:',
    '  - name: build',
    '    done: true',
    '  - name: test',
    '    done: false',
    'phase: 2',
  ].join('\n'));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(data.tasks, [{ name: 'build', done: true }, { name: 'test', done: false }]);
  assert.strictEqual(data.phase, 2);
});

test('multi-line flow sequence', () => {
  const { data, errors } = fm([
    'files_modified: [',
    '  src/a.ts,',
    '  src/b.ts',
    ']',
    'phase: 1',
  ].join('\n'));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(data.files_modified, ['src/a.ts', 'src/b.ts']);
  assert.strictEqual(data.phase, 1);
});

test('block scalar (literal) is captured, not treated as structure', () => {
  const { data, errors } = fm([
    'notes: |',
    '  line one',
    '  line two',
    'phase: 3',
  ].join('\n'));
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(data.notes, 'line one\nline two');
  assert.strictEqual(data.phase, 3);
});

test('block scalar (folded) joins lines', () => {
  const { data } = fm(['summary: >', '  a', '  b', 'phase: 1'].join('\n'));
  assert.strictEqual(data.summary, 'a b');
});

test('deep nesting does not collapse', () => {
  const { data } = fm(['a:', '  b:', '    c: 1', '  d: 2', 'e: 3'].join('\n'));
  assert.deepStrictEqual(data, { a: { b: { c: 1 }, d: 2 }, e: 3 });
});

test('full-line comments and blank lines are ignored', () => {
  const { data, errors } = fm(['# leading', '', 'phase: 1', '   # indented comment', 'plan: 2'].join('\n'));
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(data, { phase: 1, plan: 2 });
});

test('CRLF line endings parse identically', () => {
  const { data, errors } = parseFrontmatter('---\r\nphase: 1\r\ndelivery:\r\n  ticket: T-01-01\r\n---\r\nbody\r\n');
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(data, { phase: 1, delivery: { ticket: 'T-01-01' } });
});

suite('parseFrontmatter — errors are reported, never half-parsed');

test('unterminated flow collection is an error', () => {
  const { errors } = fm('files_modified: [src/a.ts, src/b.ts');
  assert.ok(errors.length > 0, 'expected an error');
  assert.match(errors[0].message, /unterminated flow/);
});

test('a line with no key is reported with its line number', () => {
  const { errors } = fm(['phase: 1', 'this line has no colon'].join('\n'));
  assert.ok(errors.length > 0);
  assert.strictEqual(errors[0].line, 2);
});

test('missing frontmatter yields data === null, not a crash', () => {
  const { data, errors } = parseFrontmatter('# Just a heading\n\nbody\n');
  assert.strictEqual(data, null);
  assert.deepStrictEqual(errors, []);
});

test('empty frontmatter yields an empty map', () => {
  const { data, errors } = parseFrontmatter('---\n\n---\nbody\n');
  assert.deepStrictEqual(data, {});
  assert.deepStrictEqual(errors, []);
});

suite('plan acceptance criteria — Shipyard headings and GSD <success_criteria>');

test('a "## Acceptance criteria" section yields its list items up to the next heading', () => {
  const plan = '## Acceptance criteria\n- one\nprose\n2. two\n### Verification commands\n- npm test\n';
  assert.deepStrictEqual(planAcceptanceCriteria(plan), ['- one', '2. two']);
  assert.deepStrictEqual(planSection(plan, 'Verification commands'), ['- npm test']);
});

test('a GSD <success_criteria> block yields its list items without any heading', () => {
  const plan = '<objective>\n- not a criterion\n</objective>\r\n  <success_criteria>\r\n- [ ] signs the envelope\r\n* keeps the audit\r\n3. returns 201\r\nprose only\r\n  </success_criteria>\r\n<output>\n- not either\n</output>\n';
  assert.deepStrictEqual(planAcceptanceCriteria(plan), ['- [ ] signs the envelope', '* keeps the audit', '3. returns 201']);
});

test('a wrapped criterion keeps its continuation lines', () => {
  assert.deepStrictEqual(planAcceptanceCriteria('## Acceptance criteria\n- refuses a login\n  after three failures\n- logs it\n'),
    ['- refuses a login after three failures', '- logs it']);
});

test('a prose-only or missing criteria block yields no criteria', () => {
  assert.deepStrictEqual(planAcceptanceCriteria('<success_criteria>\nAll measurable.\n</success_criteria>\n'), []);
  assert.deepStrictEqual(planAcceptanceCriteria('## Goal\n- ship\n'), []);
  assert.deepStrictEqual(planAcceptanceCriteria('Inline <success_criteria> mention\n- not a block\n'), []);
});

test('a heading above the GSD block keeps the heading result unchanged and adds nothing twice', () => {
  const gsd = '<success_criteria>\n- one\n- two\n</success_criteria>\n';
  const patched = '## Acceptance criteria\n' + gsd;
  assert.deepStrictEqual(planAcceptanceCriteria(patched), planSection(patched, 'Acceptance criteria'));
  assert.deepStrictEqual(planAcceptanceCriteria(patched), planAcceptanceCriteria(gsd));
  assert.deepStrictEqual(planAcceptanceCriteria('## Acceptance criteria\n- one\n\n## Notes\n' + '<success_criteria>\n- one\n- extra\n</success_criteria>\n'),
    ['- one', '- extra']);
});

test('list items, wrapped lines, blank lines and HTML comments are not unlisted text', () => {
  const plan = ['## Acceptance criteria', '', '<!-- a note', 'over two lines -->', '- [ ] one', '  wrapped onto a second line', '', '2. two <!-- aside -->', '',
    '## Test strategy', 'prose outside the section', '<success_criteria>', '<!-- note -->', '* three', '</success_criteria>'].join('\n');
  assert.deepStrictEqual(planUnlistedCriteriaText(plan), []);
  assert.deepStrictEqual(planUnlistedCriteriaText('## Goal\nship it\n'), []);
});

test('the first unlisted line of each criteria section is returned', () => {
  const plan = ['## Acceptance criteria', '- one', '### Later checks', '- two', '## Next', 'outside',
    '<success_criteria>', '- three', 'Done when green.', 'And more.', '</success_criteria>',
    '<success_criteria>', '| Case | Result |', '</success_criteria>'].join('\r\n');
  assert.deepStrictEqual(planUnlistedCriteriaText(plan), ['### Later checks', 'Done when green.', '| Case | Result |']);
  assert.deepStrictEqual(planAcceptanceCriteria(plan), ['- one', '- three']);
});

test('the acceptance section runs to the next heading of the same or a higher level', () => {
  assert.deepStrictEqual(planUnlistedCriteriaText('## Acceptance criteria\n- one\n### Sub\n- two\n'), ['### Sub']);
  assert.deepStrictEqual(planUnlistedCriteriaText('### Acceptance criteria\n- one\n#### Sub\n- two\n'), ['#### Sub']);
  assert.deepStrictEqual(planUnlistedCriteriaText('### Acceptance criteria\n- one\n## Next\nprose\n'), []);
  assert.deepStrictEqual(planUnlistedCriteriaText('### Acceptance criteria\n- one\n### Next\nprose\n'), []);
});

test('an item the parser loses behind a commented-out heading is returned', () => {
  const plan = '## Acceptance criteria\n- a\n<!--\n### Deferred\n-->\n- b\n';
  assert.deepStrictEqual(planAcceptanceCriteria(plan), ['- a']);
  assert.deepStrictEqual(planUnlistedCriteriaText(plan), ['- b']);
});

test('a success_criteria block inside the acceptance section is judged once, as its own section', () => {
  assert.deepStrictEqual(planUnlistedCriteriaText('## Acceptance criteria\n- a\n\n<success_criteria>\n- b\n</success_criteria>\n'), []);
  assert.deepStrictEqual(planUnlistedCriteriaText('## Acceptance criteria\n- a\n\n<success_criteria>\nAll measurable.\n</success_criteria>\n'), ['All measurable.']);
});

suite('planAcceptanceCriteriaLines');

test('each listed criterion carries the 1-based number of its first line', () => {
  const plan = ['# Plan', '', '## Acceptance criteria', '', '- one', '  wrapped onto a second line', '- twin', '- twin', '', '## Next',
    '<success_criteria>', '- one', '- gsd', '  wrapped too', '- gsd', '</success_criteria>', 'text', '<success_criteria> - inline', '* last',
    '</success_criteria>'].join('\r\n');
  assert.deepStrictEqual(planAcceptanceCriteriaLines(plan), [
    { text: '- one wrapped onto a second line', line: 5 }, { text: '- twin', line: 7 }, { text: '- twin', line: 8 },
    { text: '- one', line: 12 }, { text: '- gsd wrapped too', line: 13 }, { text: '- gsd', line: 15 },
    { text: '- inline', line: 18 }, { text: '* last', line: 19 }]);
  assert.deepStrictEqual(planAcceptanceCriteriaLines(plan).map(entry => entry.text), planAcceptanceCriteria(plan));
});

test('a plan without listed criteria yields no lines', () => {
  assert.deepStrictEqual(planAcceptanceCriteriaLines('## Goal\n- ship\n'), []);
  assert.deepStrictEqual(planAcceptanceCriteriaLines('<success_criteria>\nAll measurable.\n</success_criteria>\n'), []);
});

done();
