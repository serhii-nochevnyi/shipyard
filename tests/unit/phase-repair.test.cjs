'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture } = require('./rc55-fixture.cjs');

const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const modulePath = path.join(scripts, 'phase-repair.cjs');
const repair = require(modulePath);
const { subjectViolations } = require(path.join(scripts, 'pr-hygiene.cjs'));
const { verificationBullets } = require(path.join(scripts, 'host-verification.cjs'));
const { parseFrontmatter, planAcceptanceCriteria } = require(path.join(scripts, 'frontmatter.cjs'));
const { bindEpic, createRunController } = require(path.join(scripts, 'run-controller.cjs'));
const validator = path.join(scripts, 'validate-graph.cjs');
const {
  SOURCES, REASONS, ADMIT_REASONS, HUMAN_REASONS, TITLE_MAX_BYTES, SCOPE_MAX_BYTES, FILES_MAX, PATH_MAX_BYTES,
  normalizeFiles, collect, adrLabels, classify, admit, run,
} = repair;

const decisionOf = (changes = 'none', touches = []) => ({ touches, changes });
const ticket = (extra = {}) => ({
  title: 'Repair the widget parser',
  scope: 'Make the widget parser reject an empty header.',
  files: ['src/widget.cjs'],
  depends_on: [],
  decision: decisionOf(),
  ...extra,
});
const row = (id, extra = {}) => ({ finding_id: id, ...ticket(extra) });
const flat = (id, extra = {}) => ({ id, ...ticket(), signature: null, ...extra });
const finding = (id, type, extra = {}) => ({ id, type, blocking: true, summary: `finding ${id}`, ...extra });
const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

const flatAdr = (...bullets) => `# ADR-040 — x\n\n## Decision\n\n${bullets.map((bullet) => `- ${bullet}`).join('\n')}\n`;
const NAMES = ['ADR-040-x.md', 'ADR-040-DATA-MODEL.md', 'ADR-041-y.md', 'README.md'];
const RECORDS = {
  'ADR-040-x.md': flatAdr('R-1 Models: use two models', 'R-2 Prompts: re-read the step'),
  'ADR-040-DATA-MODEL.md': flatAdr('Z-9 must never be read for ADR-040'),
  'ADR-041-y.md': flatAdr('a decision that carries no label'),
};
const LABELS = { 'ADR-040': ['R-1', 'R-2'], 'ADR-041': [], 'ADR-099': null };
const DECLARATIONS = ['src/**', 'docs/guide.md', 'plugins/x/*.cjs', 'tools'];
const touch = (adr, label) => ({ adr, label });
const fixOf = (extra = {}) => ({
  key: 'code-review:F-1', source: 'code-review', id: 'F-1', title: 'Repair', scope: 'Repair it.',
  files: ['src/a.cjs'], depends_on: [], decision: decisionOf(), signature: null, ...extra,
});
const verdict = (fix, extra = {}) => classify(fix, { declarations: DECLARATIONS, adrLabels: LABELS, ...extra });

test('the constants are the contract later tickets rely on', () => {
  assert.deepEqual(SOURCES, ['code-review', 'integrator', 'arch-review', 'epic-ci', 'shared-cause']);
  assert.deepEqual(REASONS, [
    'fix_ticket_incomplete', 'fix_ticket_too_large', 'files_invalid', 'files_outside_phase', 'decision_missing',
    'decision_changed', 'decision_unsure', 'adr_unresolved', 'adr_without_labels', 'label_unknown', 'adr_outdated',
    'no_fix_ticket',
  ]);
  assert.deepEqual([TITLE_MAX_BYTES, SCOPE_MAX_BYTES, FILES_MAX, PATH_MAX_BYTES], [256, 16384, 64, 512]);
  assert.ok(Object.isFrozen(SOURCES) && Object.isFrozen(REASONS));
  assert.deepEqual(ADMIT_REASONS, ['epic_membership_fixed', 'validation_failed']);
  assert.deepEqual(HUMAN_REASONS, [...REASONS, ...ADMIT_REASONS]);
  assert.ok(Object.isFrozen(ADMIT_REASONS) && Object.isFrozen(HUMAN_REASONS));
  assert.equal(Object.keys(repair).sort().join(), 'ADMIT_REASONS,FILES_MAX,HUMAN_REASONS,PATH_MAX_BYTES,REASONS,SCOPE_MAX_BYTES,SOURCES,TITLE_MAX_BYTES,admit,adrLabels,classify,collect,normalizeFiles,run');
});

test('normalizeFiles sorts, de-duplicates and strips one leading ./', () => {
  assert.deepEqual(normalizeFiles(['./b.cjs', 'a.cjs', 'a.cjs']), { files: ['a.cjs', 'b.cjs'], invalid: [] });
  assert.deepEqual(normalizeFiles(['node_modules/@scope/pkg/index.js', 'plugins/x/a-b_c.v2.cjs']).invalid, []);
  assert.deepEqual(normalizeFiles(['a+b=c~d%e.txt']).files, ['a+b=c~d%e.txt']);
  assert.deepEqual(normalizeFiles(['.hidden/file']).files, ['.hidden/file']);
});

test('normalizeFiles reports every entry that is not a plain exact path', () => {
  const bad = ['/etc/x', 'a\\b', 'a#b', 'a//b', 'a/../b', 'a/./b', '', 'src/*.ts', 'src/dir/', 'src/dir/**', 'a?b', 'a b',
    'a\nb', 'a:b', 'a,b', 'a"b', 'a\tb', 'a\0b', '../a', '.', '..', './', '././a', 'a[1]', 'a{b}', "a'b", 'a;b', 'a|b'];
  for (const entry of [...bad, 7, null, undefined, {}, ['a']]) {
    const result = normalizeFiles([entry]);
    assert.deepEqual(result.files, [], JSON.stringify(entry));
    assert.deepEqual(result.invalid, [entry], JSON.stringify(entry));
  }
  assert.deepEqual(normalizeFiles(['ok.cjs', 'a b', 'also/ok.cjs', 3]), { files: ['also/ok.cjs', 'ok.cjs'], invalid: ['a b', 3] });
});

test('normalizeFiles bounds a path at PATH_MAX_BYTES and refuses a non-ASCII name', () => {
  assert.deepEqual(normalizeFiles(['a'.repeat(PATH_MAX_BYTES)]).invalid, []);
  assert.deepEqual(normalizeFiles(['a'.repeat(PATH_MAX_BYTES + 1)]).files, []);
  assert.deepEqual(normalizeFiles(['é'.repeat(10)]).files, []);
});

test('normalizeFiles answers an empty result for a non-array', () => {
  for (const value of [undefined, null, 'a.cjs', {}]) assert.deepEqual(normalizeFiles(value), { files: [], invalid: [] });
});

test('collect with no argument or empty sources returns nothing', () => {
  assert.deepEqual(collect(), { fixes: [], human: [] });
  assert.deepEqual(collect({}), { fixes: [], human: [] });
  assert.deepEqual(collect({ codeReview: [], integrator: [], archReview: [], epicCi: [], sharedCause: [] }), { fixes: [], human: [] });
});

test('collect rejects a non-array source with TypeError', () => {
  for (const name of ['codeReview', 'integrator', 'archReview', 'epicCi', 'sharedCause']) {
    for (const value of ['x', {}, 7, null, true]) assert.throws(() => collect({ [name]: value }), TypeError, `${name}=${JSON.stringify(value)}`);
  }
  assert.throws(() => collect('x'), TypeError);
  assert.throws(() => collect(null), TypeError);
  assert.throws(() => collect([]), TypeError);
});

test('collect normalizes a code review row', () => {
  const decision = decisionOf('none', [touch('ADR-040', 'R-1')]);
  const { fixes, human } = collect({ codeReview: [row('F-1', { files: ['./b.cjs', 'a.cjs', 'a.cjs'], depends_on: ['T-2', 'T-1', 'T-1'], decision })] });
  assert.deepEqual(human, []);
  assert.deepEqual(fixes, [{
    key: 'code-review:F-1', source: 'code-review', id: 'F-1', title: 'Repair the widget parser',
    scope: 'Make the widget parser reject an empty header.', files: ['a.cjs', 'b.cjs'], depends_on: ['T-1', 'T-2'],
    decision, signature: null,
  }]);
  assert.notEqual(fixes[0].decision, decision);
});

test('collect turns a malformed or absent decision into null', () => {
  const rows = [
    row('F-1', { decision: { changes: 'none' } }),
    row('F-2', { decision: decisionOf('maybe') }),
    row('F-3', { decision: decisionOf('none', [touch('adr-040', 'R-1')]) }),
    row('F-4', { decision: undefined }),
    row('F-5', { decision: 'none' }),
  ];
  const { fixes } = collect({ codeReview: rows });
  assert.deepEqual(fixes.map((fix) => fix.decision), [null, null, null, null, null]);
});

test('collect trims title and scope and defaults depends_on to an empty list', () => {
  const { fixes } = collect({ codeReview: [{ finding_id: 'F-1', title: '  Repair  ', scope: '\n Repair it.\n', files: ['a.cjs'] }] });
  assert.equal(fixes[0].title, 'Repair');
  assert.equal(fixes[0].scope, 'Repair it.');
  assert.deepEqual(fixes[0].depends_on, []);
});

test('collect reads the decision of an integrator fix-ticket or fix finding from its fix_ticket', () => {
  const decision = decisionOf('none', [touch('ADR-041', 'R-3')]);
  const { fixes, human } = collect({
    integrator: [
      finding('I-1', 'fix-ticket', { blocking: false, fix_ticket: ticket({ decision }) }),
      finding('I-2', 'fix', { fix_ticket: ticket({ files: ['b.cjs'] }) }),
      finding('I-3', 'informational', { fix_ticket: ticket() }),
      finding('I-4', 'human-question', { question: 'which?' }),
      finding('I-5', 'violation'),
      finding('I-6', 'adr-outdated'),
      finding('I-7', 'note'),
    ],
  });
  assert.deepEqual(human, []);
  assert.deepEqual(fixes.map((fix) => [fix.key, fix.source, fix.id]), [['integrator:I-1', 'integrator', 'I-1'], ['integrator:I-2', 'integrator', 'I-2']]);
  assert.deepEqual(fixes[0].decision, decision);
  assert.deepEqual(fixes[0].files, ['src/widget.cjs']);
  assert.deepEqual(fixes[1].files, ['b.cjs']);
});

test('collect collects an architecture violation that carries a fix_ticket', () => {
  const { fixes, human } = collect({ archReview: [finding('A-1', 'violation', { fix_ticket: ticket({ depends_on: ['T-9'] }) })] });
  assert.deepEqual(human, []);
  assert.equal(fixes.length, 1);
  assert.deepEqual([fixes[0].key, fixes[0].source, fixes[0].id, fixes[0].depends_on], ['arch-review:A-1', 'arch-review', 'A-1', ['T-9']]);
});

test('collect hands a blocking violation without a fix_ticket to the human and ignores a non-blocking one', () => {
  const { fixes, human } = collect({
    archReview: [
      finding('A-1', 'violation'),
      finding('A-2', 'violation', { blocking: false }),
      finding('A-3', 'violation', { blocking: undefined }),
      finding('A-4', 'violation', { fix_ticket: null }),
      finding('A-5', 'informational', { blocking: false }),
      finding('A-6', 'note', { blocking: false }),
      finding('A-7', 'conform'),
    ],
  });
  assert.deepEqual(fixes, []);
  assert.deepEqual(human.map((item) => [item.key, item.reason]), [
    ['arch-review:A-1', 'no_fix_ticket'], ['arch-review:A-3', 'no_fix_ticket'], ['arch-review:A-4', 'no_fix_ticket'],
  ]);
});

test('collect never turns an adr-outdated finding into a fix', () => {
  const { fixes, human } = collect({
    archReview: [
      finding('A-1', 'adr-outdated'),
      finding('A-2', 'adr-outdated', { blocking: false }),
      finding('A-3', 'adr-outdated', { fix_ticket: ticket() }),
      finding('A-4', 'adr-outdated', { fix_ticket: 'broken' }),
    ],
  });
  assert.deepEqual(fixes, []);
  assert.deepEqual(human.map((item) => [item.key, item.reason]), [
    ['arch-review:A-1', 'adr_outdated'], ['arch-review:A-2', 'adr_outdated'], ['arch-review:A-3', 'adr_outdated'], ['arch-review:A-4', 'adr_outdated'],
  ]);
});

test('collect normalizes the CI sources and keeps a string signature only', () => {
  const decision = decisionOf('none', [touch('ADR-040', 'R-2')]);
  const { fixes, human } = collect({
    epicCi: [flat('ci-1', { decision, signature: 'sig-abc' })],
    sharedCause: [flat('cause-1', { files: ['package-lock.json'], signature: 7 }), flat('cause-2', { signature: 'sig-def' })],
  });
  assert.deepEqual(human, []);
  assert.deepEqual(fixes.map((fix) => [fix.key, fix.source, fix.signature]), [
    ['epic-ci:ci-1', 'epic-ci', 'sig-abc'], ['shared-cause:cause-1', 'shared-cause', null], ['shared-cause:cause-2', 'shared-cause', 'sig-def'],
  ]);
  assert.deepEqual(fixes[0].decision, decision);
});

test('collect keeps source order, then input order', () => {
  const { fixes } = collect({
    sharedCause: [flat('s-2'), flat('s-1')],
    epicCi: [flat('e-1')],
    archReview: [finding('a-1', 'violation', { fix_ticket: ticket() })],
    integrator: [finding('i-2', 'fix', { fix_ticket: ticket() }), finding('i-1', 'fix-ticket', { fix_ticket: ticket() })],
    codeReview: [row('c-2'), row('c-1')],
  });
  assert.deepEqual(fixes.map((fix) => fix.key), [
    'code-review:c-2', 'code-review:c-1', 'integrator:i-2', 'integrator:i-1', 'arch-review:a-1', 'epic-ci:e-1', 'shared-cause:s-2', 'shared-cause:s-1',
  ]);
  assert.deepEqual(fixes.map((fix) => fix.source), ['code-review', 'code-review', 'integrator', 'integrator', 'arch-review', 'epic-ci', 'shared-cause', 'shared-cause']);
});

test('collect keeps the first of a repeated key, in the fixes and across the human list', () => {
  const { fixes, human } = collect({
    codeReview: [row('F-1', { title: 'first' }), row('F-1', { title: 'second' })],
    archReview: [finding('A-1', 'adr-outdated'), finding('A-1', 'adr-outdated', { summary: 'again' })],
  });
  assert.deepEqual(fixes.map((fix) => fix.title), ['first']);
  assert.equal(human.length, 1);
  assert.equal(human[0].key, 'arch-review:A-1');
});

test('collect reports a missing id or a missing title, scope or files as incomplete', () => {
  const broken = [
    row('F-1', { title: '' }),
    row('F-2', { title: '   ' }),
    row('F-3', { title: 7 }),
    row('F-4', { scope: '' }),
    row('F-5', { scope: undefined }),
    row('F-6', { files: [] }),
    row('F-7', { files: undefined }),
    row('F-8', { files: 'a.cjs' }),
    row('F-9', { depends_on: 'T-1' }),
    row('F-10', { depends_on: ['T-1', 'bad id'] }),
    row('F-11', { depends_on: ['-T-1'] }),
    row('F-12', { depends_on: [3] }),
    { ...ticket() },
    { finding_id: '', ...ticket() },
    { finding_id: 5, ...ticket() },
    null,
    'text',
  ];
  const { fixes, human } = collect({ codeReview: broken });
  assert.deepEqual(fixes, []);
  assert.equal(human.length, broken.length);
  assert.ok(human.every((item) => item.reason === 'fix_ticket_incomplete'));
  assert.deepEqual(human.slice(0, 12).map((item) => item.key), broken.slice(0, 12).map((item) => `code-review:${item.finding_id}`));
});

test('collect reports an integrator or architecture finding with no usable fix_ticket as incomplete', () => {
  const { fixes, human } = collect({
    integrator: [finding('I-1', 'fix-ticket'), finding('I-2', 'fix', { fix_ticket: 'text' }), finding('I-3', 'fix', { fix_ticket: ticket({ title: '' }) })],
    archReview: [finding('A-1', 'violation', { fix_ticket: [] }), finding('A-2', 'violation', { fix_ticket: ticket({ files: [] }) })],
  });
  assert.deepEqual(fixes, []);
  assert.deepEqual(human.map((item) => [item.key, item.reason]), [
    ['integrator:I-1', 'fix_ticket_incomplete'], ['integrator:I-2', 'fix_ticket_incomplete'], ['integrator:I-3', 'fix_ticket_incomplete'],
    ['arch-review:A-1', 'fix_ticket_incomplete'], ['arch-review:A-2', 'fix_ticket_incomplete'],
  ]);
});

test('collect never truncates: an oversize fix is a human item', () => {
  const files = (count) => Array.from({ length: count }, (_, index) => `src/f${index}.cjs`);
  const accepted = collect({ codeReview: [
    row('ok-scope', { scope: 'x'.repeat(SCOPE_MAX_BYTES) }),
    row('ok-title', { title: 'x'.repeat(TITLE_MAX_BYTES) }),
    row('ok-files', { files: files(FILES_MAX) }),
    row('ok-path', { files: ['a'.repeat(PATH_MAX_BYTES)] }),
  ] });
  assert.deepEqual(accepted.human, []);
  assert.equal(accepted.fixes.length, 4);
  assert.equal(accepted.fixes[0].scope.length, SCOPE_MAX_BYTES);
  assert.equal(accepted.fixes[2].files.length, FILES_MAX);

  const refused = collect({ codeReview: [
    row('big-scope', { scope: 'x'.repeat(SCOPE_MAX_BYTES + 1) }),
    row('big-scope-bytes', { scope: 'é'.repeat(SCOPE_MAX_BYTES / 2 + 1) }),
    row('big-title', { title: 'x'.repeat(TITLE_MAX_BYTES + 1) }),
    row('big-files', { files: files(FILES_MAX + 1) }),
    row('big-path', { files: ['a'.repeat(PATH_MAX_BYTES + 1)] }),
    row('big-path-bytes', { files: ['é'.repeat(PATH_MAX_BYTES / 2 + 1)] }),
    row('big-depends', { depends_on: Array.from({ length: FILES_MAX + 1 }, (_, index) => `T-${index}`) }),
    row('big-depend', { depends_on: ['T'.repeat(PATH_MAX_BYTES + 1)] }),
  ] });
  assert.deepEqual(refused.fixes, []);
  assert.deepEqual(refused.human.map((item) => item.reason), Array(8).fill('fix_ticket_too_large'));
});

test('collect reports a file the ownership matcher cannot answer exactly as files_invalid', () => {
  const { fixes, human } = collect({ codeReview: [
    row('G-1', { files: ['src/*.ts'] }),
    row('G-2', { files: ['src/dir/**'] }),
    row('G-3', { files: ['a.cjs', 'b c.cjs'] }),
    row('G-4', { files: ['/abs/path.cjs'] }),
    row('G-5', { files: [7] }),
    row('G-6', { files: ['a/../b.cjs'] }),
  ] });
  assert.deepEqual(fixes, []);
  assert.deepEqual(human.map((item) => item.reason), Array(6).fill('files_invalid'));
});

test('collect checks incomplete before too large before invalid', () => {
  const { human } = collect({ codeReview: [
    row('O-1', { title: '', scope: 'x'.repeat(SCOPE_MAX_BYTES + 1), files: ['a b'] }),
    row('O-2', { scope: 'x'.repeat(SCOPE_MAX_BYTES + 1), files: ['a b'] }),
    row('O-3', { files: ['a b'] }),
    row('O-4', { files: ['a b c'.repeat(200)] }),
  ] });
  assert.deepEqual(human.map((item) => item.reason), ['fix_ticket_incomplete', 'fix_ticket_too_large', 'files_invalid', 'fix_ticket_too_large']);
});

test('a human item has exactly the contract keys and a one-line summary of at most 300 characters', () => {
  const long = `${'long '.repeat(200)}\nsecond line\u0007`;
  const { human } = collect({
    codeReview: [row('H-1', { title: '' })],
    archReview: [finding('H-2', 'violation', { summary: long }), finding('H-3', 'adr-outdated', { summary: long })],
  });
  assert.equal(human.length, 3);
  for (const item of human) {
    assert.deepEqual(Object.keys(item), ['key', 'source', 'id', 'reason', 'summary']);
    assert.ok(REASONS.includes(item.reason));
    assert.ok(SOURCES.includes(item.source));
    assert.equal(item.key, `${item.source}:${item.id}`);
    assert.ok(item.summary.length > 0 && item.summary.length <= 300, item.summary.length);
    assert.doesNotMatch(item.summary, /[\u0000-\u001f\u007f]/);
  }
});

test('collect and classify leave frozen input untouched', () => {
  const input = deepFreeze({
    codeReview: [row('F-1', { files: ['./b.cjs', 'a.cjs'], depends_on: ['T-2', 'T-1'] })],
    integrator: [finding('I-1', 'fix', { fix_ticket: ticket() })],
    archReview: [finding('A-1', 'adr-outdated')],
    epicCi: [flat('E-1')],
    sharedCause: [flat('S-1', { files: ['a b'] })],
  });
  const { fixes, human } = collect(input);
  assert.equal(fixes.length, 3);
  assert.equal(human.length, 2);
  assert.deepEqual(input.codeReview[0].files, ['./b.cjs', 'a.cjs']);
  const context = deepFreeze({ declarations: [...DECLARATIONS], adrLabels: { ...LABELS }, extraOwned: [] });
  assert.equal(classify(deepFreeze(fixOf()), context).admit, true);
});

test('adrLabels reads the primary record of each id and nothing else', () => {
  const reads = [];
  const read = (name) => { reads.push(name); return RECORDS[name]; };
  assert.deepEqual(adrLabels(['ADR-040', 'ADR-041', 'ADR-099'], { names: NAMES, read }), LABELS);
  assert.deepEqual(reads.sort(), ['ADR-040-x.md', 'ADR-041-y.md']);
});

test('adrLabels maps an unreadable or malformed id to null and an empty list to an empty map', () => {
  const throwing = () => { throw new Error('gone'); };
  assert.deepEqual(adrLabels(['ADR-040'], { names: NAMES, read: throwing }), { 'ADR-040': null });
  assert.deepEqual(adrLabels(['ADR-040'], { names: NAMES, read: () => 7 }), { 'ADR-040': null });
  assert.deepEqual(adrLabels(['ADR-5', 'ADR-0400', 'x', 'ADR-040\nADR-041'], { names: NAMES, read: (name) => RECORDS[name] }),
    { 'ADR-5': null, 'ADR-0400': null, x: null, 'ADR-040\nADR-041': null });
  assert.deepEqual(adrLabels([], { names: NAMES, read: () => assert.fail('no id, no read') }), {});
  assert.equal(Object.getPrototypeOf(adrLabels(['__proto__'], { names: NAMES, read: () => '' })), Object.prototype);
});

test('adrLabels rejects bad arguments with TypeError', () => {
  assert.throws(() => adrLabels('ADR-040', { names: NAMES, read: () => '' }), TypeError);
  assert.throws(() => adrLabels(['ADR-040'], { names: 'x', read: () => '' }), TypeError);
  assert.throws(() => adrLabels(['ADR-040'], { names: NAMES }), TypeError);
  assert.throws(() => adrLabels(['ADR-040']), TypeError);
});

test('classify admits a fix inside the phase files that touches no recorded decision', () => {
  const result = verdict(fixOf());
  assert.equal(result.admit, true);
  assert.equal(result.reason, null);
  assert.equal(typeof result.detail, 'string');
  assert.deepEqual(Object.keys(result), ['admit', 'reason', 'detail']);
});

test('classify admits a file owned through a subtree, a bare directory, a glob or an exact declaration', () => {
  for (const file of ['src/deep/er/a.cjs', 'docs/guide.md', 'plugins/x/a.cjs', 'tools/a/b.cjs', 'tools']) {
    assert.equal(verdict(fixOf({ files: [file] })).admit, true, file);
  }
  assert.equal(verdict(fixOf({ files: ['src/a.cjs', 'docs/guide.md', 'plugins/x/b.cjs'] })).admit, true);
});

test('classify refuses a file owned by no declaration, and extraOwned can own it', () => {
  for (const file of ['lib/a.cjs', 'docs/other.md', 'plugins/x/deep/a.cjs', 'plugins/y/a.cjs', 'package-lock.json']) {
    const result = verdict(fixOf({ files: ['src/a.cjs', file] }));
    assert.deepEqual([result.admit, result.reason], [false, 'files_outside_phase'], file);
    assert.ok(result.detail.includes(file), result.detail);
  }
  const outside = fixOf({ files: ['src/a.cjs', 'package-lock.json'] });
  assert.equal(verdict(outside, { extraOwned: ['package-lock.json'] }).admit, true);
  assert.equal(verdict(outside, { extraOwned: ['.github/**'] }).reason, 'files_outside_phase');
  assert.equal(verdict(outside, { declarations: [], extraOwned: ['package-lock.json', 'src'] }).admit, true);
});

test('classify fails closed when the declarations are unusable', () => {
  for (const declarations of [undefined, null, 'src/**', [], [7, null, {}], ['src/[a].cjs', 'src/**/a.cjs']]) {
    assert.equal(classify(fixOf(), { declarations, adrLabels: LABELS }).reason, 'files_outside_phase', JSON.stringify(declarations));
  }
});

test('classify refuses a fix whose files are invalid or missing', () => {
  for (const files of [['src/*.ts'], ['src/a.cjs', 'a b'], [], undefined, 'src/a.cjs', [7]]) {
    const result = verdict(fixOf({ files }));
    assert.deepEqual([result.admit, result.reason], [false, 'files_invalid'], JSON.stringify(files));
  }
  assert.ok(verdict(fixOf({ files: ['src/a.cjs', 'a b'] })).detail.includes('a b'));
  assert.equal(verdict(null).reason, 'files_invalid');
  assert.equal(verdict(undefined).reason, 'files_invalid');
});

test('classify refuses an absent, malformed, changed or unsure decision', () => {
  assert.equal(verdict(fixOf({ decision: null })).reason, 'decision_missing');
  assert.equal(verdict(fixOf({ decision: undefined })).reason, 'decision_missing');
  assert.equal(verdict(fixOf({ decision: { touches: 'x', changes: 'none' } })).reason, 'decision_missing');
  assert.equal(verdict(fixOf({ decision: { touches: [], changes: 'maybe' } })).reason, 'decision_missing');
  assert.equal(verdict(fixOf({ decision: decisionOf('changed') })).reason, 'decision_changed');
  assert.equal(verdict(fixOf({ decision: decisionOf('unsure') })).reason, 'decision_unsure');
  assert.equal(verdict(fixOf({ decision: decisionOf('changed', [touch('ADR-040', 'R-1')]) })).reason, 'decision_changed');
  assert.equal(verdict(fixOf({ decision: decisionOf('unsure', [touch('ADR-099', 'R-1')]) })).reason, 'decision_unsure');
});

test('classify checks every touched decision against the committed labels', () => {
  const touched = (...touches) => verdict(fixOf({ decision: decisionOf('none', touches) }));
  assert.equal(touched(touch('ADR-040', 'R-1')).admit, true);
  assert.equal(touched(touch('ADR-040', 'R-2'), touch('ADR-040', 'R-1')).admit, true);

  const unresolved = touched(touch('ADR-099', 'R-1'));
  assert.deepEqual([unresolved.admit, unresolved.reason], [false, 'adr_unresolved']);
  assert.ok(unresolved.detail.includes('ADR-099'));
  assert.equal(touched(touch('ADR-123', 'R-1')).reason, 'adr_unresolved');

  const empty = touched(touch('ADR-041', 'R-1'));
  assert.deepEqual([empty.admit, empty.reason], [false, 'adr_without_labels']);
  assert.ok(empty.detail.includes('ADR-041'));

  const unknown = touched(touch('ADR-040', 'R-9'));
  assert.deepEqual([unknown.admit, unknown.reason], [false, 'label_unknown']);
  assert.ok(unknown.detail.includes('R-9') && unknown.detail.includes('ADR-040'));
});

test('classify reports the first failing touch', () => {
  const touched = (...touches) => verdict(fixOf({ decision: decisionOf('none', touches) }));
  assert.equal(touched(touch('ADR-040', 'R-9'), touch('ADR-099', 'R-1')).reason, 'label_unknown');
  assert.equal(touched(touch('ADR-099', 'R-1'), touch('ADR-040', 'R-9')).reason, 'adr_unresolved');
  const second = touched(touch('ADR-040', 'R-1'), touch('ADR-041', 'R-1'));
  assert.equal(second.reason, 'adr_without_labels');
  assert.ok(second.detail.includes('ADR-041'));
});

test('classify ignores an adrLabels entry that is not an array and an inherited key', () => {
  const touched = (labels) => classify(fixOf({ decision: decisionOf('none', [touch('ADR-040', 'R-1')]) }), { declarations: DECLARATIONS, adrLabels: labels });
  assert.equal(touched({ 'ADR-040': 'R-1' }).reason, 'adr_unresolved');
  assert.equal(touched({}).reason, 'adr_unresolved');
  assert.equal(touched(undefined).reason, 'adr_unresolved');
  assert.equal(touched(Object.create({ 'ADR-040': ['R-1'] })).reason, 'adr_unresolved');
});

test('classify runs its checks in the stated order', () => {
  const changed = decisionOf('changed', [touch('ADR-099', 'R-1')]);
  assert.equal(verdict(fixOf({ files: ['a b'], decision: null })).reason, 'files_invalid');
  assert.equal(verdict(fixOf({ files: ['lib/a.cjs'], decision: changed })).reason, 'files_outside_phase');
  assert.equal(verdict(fixOf({ decision: null })).reason, 'decision_missing');
  assert.equal(verdict(fixOf({ decision: changed })).reason, 'decision_changed');
  assert.equal(verdict(fixOf({ decision: decisionOf('unsure', [touch('ADR-099', 'R-1')]) })).reason, 'decision_unsure');
  assert.equal(verdict(fixOf({ decision: decisionOf('none', [touch('ADR-099', 'R-1')]) })).reason, 'adr_unresolved');
});

test('a collected fix flows through adrLabels and classify end to end', () => {
  const read = (name) => RECORDS[name];
  const decision = decisionOf('none', [touch('ADR-040', 'R-2')]);
  const { fixes } = collect({ codeReview: [row('F-1', { files: ['src/widget.cjs'], decision }), row('F-2', { files: ['lib/x.cjs'], decision })] });
  const labels = adrLabels([...new Set(fixes.flatMap((fix) => fix.decision.touches.map((entry) => entry.adr)))], { names: NAMES, read });
  const results = fixes.map((fix) => classify(fix, { declarations: DECLARATIONS, adrLabels: labels }));
  assert.deepEqual(results.map((result) => result.reason), [null, 'files_outside_phase']);
});

const PRODUCERS = {
  fix_ticket_incomplete: () => collect({ codeReview: [row('R', { title: '' })] }).human[0].reason,
  fix_ticket_too_large: () => collect({ codeReview: [row('R', { scope: 'x'.repeat(SCOPE_MAX_BYTES + 1) })] }).human[0].reason,
  files_invalid: () => collect({ codeReview: [row('R', { files: ['src/*.ts'] })] }).human[0].reason,
  files_outside_phase: () => verdict(fixOf({ files: ['lib/a.cjs'] })).reason,
  decision_missing: () => verdict(fixOf({ decision: null })).reason,
  decision_changed: () => verdict(fixOf({ decision: decisionOf('changed') })).reason,
  decision_unsure: () => verdict(fixOf({ decision: decisionOf('unsure') })).reason,
  adr_unresolved: () => verdict(fixOf({ decision: decisionOf('none', [touch('ADR-099', 'R-1')]) })).reason,
  adr_without_labels: () => verdict(fixOf({ decision: decisionOf('none', [touch('ADR-041', 'R-1')]) })).reason,
  label_unknown: () => verdict(fixOf({ decision: decisionOf('none', [touch('ADR-040', 'R-9')]) })).reason,
  adr_outdated: () => collect({ archReview: [finding('R', 'adr-outdated')] }).human[0].reason,
  no_fix_ticket: () => collect({ archReview: [finding('R', 'violation')] }).human[0].reason,
};

test('every reason in REASONS is produced by a case, and nothing else is', () => {
  assert.deepEqual(Object.keys(PRODUCERS).sort(), [...REASONS].sort());
  for (const reason of REASONS) assert.equal(PRODUCERS[reason](), reason);
});

test('collect, classify, normalizeFiles and adrLabels read and write no file', (t) => {
  const mocks = ['readFileSync', 'readdirSync', 'existsSync', 'writeFileSync'].map((name) => t.mock.method(fs, name, () => {
    throw new Error(`fs.${name} must not be called`);
  }));
  try {
    const { fixes } = collect({ codeReview: [row('F-1')] });
    assert.equal(fixes.length, 1);
    assert.equal(classify(fixes[0], { declarations: DECLARATIONS, adrLabels: LABELS }).admit, true);
    assert.deepEqual(normalizeFiles(['a.cjs', './b.cjs']).files, ['a.cjs', 'b.cjs']);
    assert.deepEqual(adrLabels(['ADR-040'], { names: NAMES, read: (name) => RECORDS[name] }), { 'ADR-040': ['R-1', 'R-2'] });
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
});

const PHASE_REL = '.planning/phases/58-widgets';
const A_BULLET = 'node --test tests/unit/a.test.cjs';

function planText(number, files, requirements, bullets = [], repo = null) {
  const section = bullets.length ? `\n## Verification commands\n\n${bullets.map((bullet) => `- \`${bullet}\``).join('\n')}\n` : '';
  return `---
phase: 58
plan: "${number}"
title: "Widget ${number}"
type: implementation
depends_on: []
files_modified:
${files.map((file) => `  - "${file}"`).join('\n')}
requirements: [${requirements.join(', ')}]
delivery:
  ticket: T-58-${number}
  risk: low
  human_checkpoint: false
${repo ? `  repo: "${repo}"\n` : ''}---
## Goal

Build it.
${section}`;
}

function validateProject(p) {
  return spawnSync(process.execPath, [validator], { cwd: p.root, env: p.env, encoding: 'utf8' });
}

function project(t, { extra = [], adr = true, files = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard repair-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, 'userInfo', () => ({ homedir: home }));
  const p = fixture(t);
  for (const file of files) p.write(file, '{}\n');
  p.write(`${PHASE_REL}/58-01-PLAN.md`, planText('01', ['src/a.js'], ['REQ-1'], [A_BULLET]));
  p.write(`${PHASE_REL}/58-02-PLAN.md`, planText('02', ['src/b.js'], ['REQ-2']));
  for (const [number, files, requirements, bullets, repo] of extra) {
    p.write(`${PHASE_REL}/58-${number}-PLAN.md`, planText(number, files, requirements, bullets, repo));
  }
  if (adr) p.write('.planning/architecture/ADR-014-x.md', '# ADR-014 — x\n\n## Decision\n\n- R-1 Models: use two models\n- R-2 Prompts: re-read the step\n');
  p.commit('plans');
  const result = validateProject(p);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const graphDir = path.join(p.root, '.planning', 'graph');
  return { ...p, graphDir, phaseDir: path.join(p.root, PHASE_REL), ticketsFile: path.join(graphDir, 'tickets.json') };
}

const snapshot = (p) => ({ listing: fs.readdirSync(p.phaseDir).sort(), graph: fs.readFileSync(p.ticketsFile) });
const argsOf = (p, sources, extra = {}) => ({ projectRoot: p.root, graphDir: p.graphDir, phaseDir: p.phaseDir, phase: 58, sources, ...extra });
const planOf = (p, entry) => fs.readFileSync(path.join(p.root, entry.plan), 'utf8');
const frontOf = (p, entry) => parseFrontmatter(planOf(p, entry)).data;
const codeRow = (id, extra = {}) => row(id, { files: ['src/a.js'], title: `Repair the widget parser for ${id}`, ...extra });
const keysAndReasons = (items) => items.map((item) => [item.key, item.reason]);

test('admit turns each admitted fix into a validated plan of the phase when no epic record exists', (t) => {
  const p = project(t);
  const result = admit(argsOf(p, {
    codeReview: [codeRow('F-1', { decision: decisionOf('none', [touch('ADR-014', 'R-1')]) })],
    integrator: [finding('I-1', 'fix', { fix_ticket: ticket({ files: ['src/b.js'] }) })],
  }));
  assert.equal(result.schema, 'shipyard.phase-repair.v1');
  assert.equal(result.phase, 58);
  assert.equal(result.bound, false);
  assert.deepEqual(result.human, []);
  assert.deepEqual(result.admitted, [
    { key: 'code-review:F-1', ticket: 'T-58-03', plan: `${PHASE_REL}/58-03-PLAN.md`, files: ['src/a.js'], depends_on: ['T-58-01'], requirements: ['REQ-1'] },
    { key: 'integrator:I-1', ticket: 'T-58-04', plan: `${PHASE_REL}/58-04-PLAN.md`, files: ['src/b.js'], depends_on: ['T-58-02'], requirements: ['REQ-2'] },
  ]);
  const [first, second] = result.admitted;
  assert.deepEqual(fs.readdirSync(p.phaseDir).sort(), ['58-01-PLAN.md', '58-02-PLAN.md', '58-03-PLAN.md', '58-04-PLAN.md']);
  const front = frontOf(p, first);
  assert.deepEqual(front.depends_on, ['T-58-01']);
  assert.deepEqual(front.files_modified, ['src/a.js']);
  assert.deepEqual(front.requirements, ['REQ-1']);
  assert.equal(front.delivery.risk, 'low');
  assert.equal(front.delivery.human_checkpoint, false);
  assert.equal(front.delivery.ticket, 'T-58-03');
  assert.equal(front.title, 'Repair the widget parser for F-1');
  assert.deepEqual(frontOf(p, second).depends_on, ['T-58-02']);
  assert.deepEqual(verificationBullets(planOf(p, first)), [A_BULLET]);
  assert.deepEqual(verificationBullets(planOf(p, second)), []);
  const graph = JSON.parse(fs.readFileSync(p.ticketsFile, 'utf8'));
  assert.deepEqual(Object.keys(graph.tickets).sort(), ['T-58-01', 'T-58-02', 'T-58-03', 'T-58-04']);
  assert.deepEqual(graph.tickets['T-58-03'].files, ['src/a.js']);
  assert.equal(graph.tickets['T-58-03'].plan, `${PHASE_REL}/58-03-PLAN.md`);
  assert.deepEqual(graph.tickets['T-58-03'].depends_on, ['T-58-01']);
});

test('admit numbers a plan after the highest one of the phase directory', (t) => {
  const p = project(t, { extra: [['07', ['src/c.js'], ['REQ-3']]] });
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1')] }));
  assert.deepEqual(result.admitted.map((entry) => [entry.ticket, entry.plan]), [['T-58-08', `${PHASE_REL}/58-08-PLAN.md`]]);
  assert.deepEqual(fs.readdirSync(p.phaseDir).sort(), ['58-01-PLAN.md', '58-02-PLAN.md', '58-07-PLAN.md', '58-08-PLAN.md']);
});

test('admit numbers with three digits once the phase reaches 100', (t) => {
  const p = project(t, { extra: [['99', ['src/c.js'], ['REQ-3']]] });
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1')] }));
  assert.deepEqual(result.admitted.map((entry) => [entry.ticket, entry.plan]), [['T-58-100', `${PHASE_REL}/58-100-PLAN.md`]]);
  assert.equal(result.human.length, 0);
});

test('admit orders a fix after an earlier admitted fix that may touch the same file', (t) => {
  const p = project(t);
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1'), codeRow('F-2')] }));
  assert.deepEqual(result.human, []);
  assert.deepEqual(result.admitted.map((entry) => [entry.ticket, entry.depends_on]), [['T-58-03', ['T-58-01']], ['T-58-04', ['T-58-01', 'T-58-03']]]);
  assert.equal(validateProject(p).status, 0);
});

test('admit keeps the fix own depends_on beside the computed ones', (t) => {
  const p = project(t);
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1', { depends_on: ['T-58-02'] })] }));
  assert.deepEqual(result.admitted[0].depends_on, ['T-58-01', 'T-58-02']);
});

test('admit admits a new file under a declared directory and returns a file no ticket declares', (t) => {
  const p = project(t, { extra: [['03', ['src/lib/**'], ['REQ-3']]] });
  const before = snapshot(p);
  const refused = admit(argsOf(p, { codeReview: [codeRow('F-9', { files: ['lib/other.js'] })] }));
  assert.deepEqual(refused.admitted, []);
  assert.deepEqual(keysAndReasons(refused.human), [['code-review:F-9', 'files_outside_phase']]);
  assert.deepEqual(snapshot(p), before);

  const result = admit(argsOf(p, { codeReview: [codeRow('F-1', { files: ['src/lib/new.js'] })] }));
  assert.deepEqual(result.human, []);
  assert.deepEqual(result.admitted.map((entry) => [entry.ticket, entry.depends_on, entry.requirements]), [['T-58-04', ['T-58-03'], ['REQ-3']]]);
  assert.deepEqual(verificationBullets(planOf(p, result.admitted[0])), []);
});

test('admit takes the requirements and the verification bullets of every owner of the files', (t) => {
  const p = project(t);
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1', { files: ['src/a.js', 'src/b.js'] })] }));
  assert.deepEqual(result.admitted[0].requirements, ['REQ-1', 'REQ-2']);
  assert.deepEqual(result.admitted[0].depends_on, ['T-58-01', 'T-58-02']);
  assert.deepEqual(verificationBullets(planOf(p, result.admitted[0])), [A_BULLET]);
});

test('admit writes nothing and names the reason when an epic record fixes the membership', (t) => {
  const p = project(t);
  assert.equal(createRunController().beginEpic(bindEpic({ graphDir: p.graphDir, phase: 58 })).binding !== undefined, true);
  assert.notEqual(createRunController().readEpic(bindEpic({ graphDir: p.graphDir, phase: 58 })).owner, null);
  const before = snapshot(p);
  const result = admit(argsOf(p, {
    codeReview: [codeRow('F-1'), codeRow('F-2', { files: ['src/b.js'] })],
    archReview: [finding('A-1', 'violation')],
  }));
  assert.equal(result.bound, true);
  assert.deepEqual(result.admitted, []);
  assert.deepEqual(keysAndReasons(result.human), [
    ['arch-review:A-1', 'no_fix_ticket'], ['code-review:F-1', 'epic_membership_fixed'], ['code-review:F-2', 'epic_membership_fixed'],
  ]);
  assert.ok(result.human.every((item) => item.summary.length > 0 && item.summary.length <= 300));
  assert.deepEqual(snapshot(p), before);
});

test('admit treats a throwing epic read as a bound epic', (t) => {
  const p = project(t);
  const before = snapshot(p);
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1')] }), { readEpic: () => { throw new Error('store unreadable'); } });
  assert.equal(result.bound, true);
  assert.deepEqual(result.admitted, []);
  assert.deepEqual(keysAndReasons(result.human), [['code-review:F-1', 'epic_membership_fixed']]);
  assert.deepEqual(snapshot(p), before);
});

test('admit treats a record in any mode, and an unusable read result, as bound', (t) => {
  const p = project(t);
  for (const view of [{ owner: { owner_id: 'x' }, mode: 'draining' }, undefined, null, {}, { owner: undefined }]) {
    const result = admit(argsOf(p, { codeReview: [codeRow('F-1')] }), { readEpic: () => view });
    assert.equal(result.bound, true, JSON.stringify(view));
    assert.deepEqual(result.admitted, []);
  }
  assert.deepEqual(fs.readdirSync(p.phaseDir).sort(), ['58-01-PLAN.md', '58-02-PLAN.md']);
});

test('admit passes the classification reasons through and still admits the sound fix', (t) => {
  const p = project(t);
  const touches = (adr, label) => decisionOf('none', [touch(adr, label)]);
  const result = admit(argsOf(p, {
    codeReview: [
      codeRow('F-1'),
      codeRow('F-2', { files: ['lib/x.js'] }),
      codeRow('F-3', { decision: decisionOf('changed') }),
      codeRow('F-4', { decision: touches('ADR-014', 'R-9') }),
      codeRow('F-5', { decision: touches('ADR-099', 'R-1') }),
      codeRow('F-6', { decision: touches('ADR-014', 'R-2') }),
    ],
  }));
  assert.deepEqual(result.admitted.map((entry) => entry.key), ['code-review:F-1', 'code-review:F-6']);
  assert.deepEqual(keysAndReasons(result.human), [
    ['code-review:F-2', 'files_outside_phase'], ['code-review:F-3', 'decision_changed'],
    ['code-review:F-4', 'label_unknown'], ['code-review:F-5', 'adr_unresolved'],
  ]);
  for (const item of result.human) {
    assert.deepEqual(Object.keys(item), ['key', 'source', 'id', 'reason', 'summary']);
    assert.ok(HUMAN_REASONS.includes(item.reason));
    assert.ok(item.summary.length > 0 && item.summary.length <= 300);
  }
});

test('admit reads the decision records of the project at this moment and treats a missing directory as no record', (t) => {
  const p = project(t, { adr: false });
  const result = admit(argsOf(p, {
    codeReview: [codeRow('F-1', { decision: decisionOf('none', [touch('ADR-014', 'R-1')]) }), codeRow('F-2')],
  }));
  assert.deepEqual(result.admitted.map((entry) => entry.key), ['code-review:F-2']);
  assert.deepEqual(keysAndReasons(result.human), [['code-review:F-1', 'adr_unresolved']]);
});

test('admit returns a fix whose owner plans yield no requirement and writes nothing', (t) => {
  const p = project(t);
  fs.rmSync(path.join(p.phaseDir, '58-01-PLAN.md'));
  fs.rmSync(path.join(p.phaseDir, '58-02-PLAN.md'));
  const before = snapshot(p);
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1')] }));
  assert.deepEqual(result.admitted, []);
  assert.deepEqual(keysAndReasons(result.human), [['code-review:F-1', 'validation_failed']]);
  assert.match(result.human[0].summary, /requirement/);
  assert.deepEqual(snapshot(p), before);
});

test('admit removes every file it wrote and leaves the graph untouched when the validator fails', (t) => {
  const p = project(t);
  const before = snapshot(p);
  const result = admit(argsOf(p, {
    codeReview: [codeRow('F-1'), codeRow('F-2', { files: ['src/b.js'], depends_on: ['T-58-99'] })],
  }));
  assert.equal(result.bound, false);
  assert.deepEqual(result.admitted, []);
  assert.deepEqual(keysAndReasons(result.human), [['code-review:F-1', 'validation_failed'], ['code-review:F-2', 'validation_failed']]);
  for (const item of result.human) {
    assert.ok(item.summary.length > 0 && item.summary.length <= 300);
    assert.doesNotMatch(item.summary, /\n/);
  }
  assert.match(result.human[0].summary, /T-58-99/);
  assert.deepEqual(snapshot(p), before);
});

test('admit never lets a title the publication hygiene refuses reach the graph', (t) => {
  const p = project(t, { extra: [['03', ['tools/gsd.js'], ['REQ-3']]] });
  assert.ok(subjectViolations('Fix ADR-014 drift').length > 0);
  assert.ok(subjectViolations('Repair gsd.js').length > 0);
  const result = admit(argsOf(p, {
    codeReview: [
      codeRow('F-1', { title: 'Fix ADR-014 drift' }),
      codeRow('F-2', { title: 'Fix "the" back\\slash # and\nnewline parser', files: ['src/b.js'] }),
      codeRow('F-3', { title: 'Update T-58-02 handling', files: ['src/a.js', 'src/b.js'] }),
      codeRow('F-4', { title: 'Fix ADR-014 drift', files: ['tools/gsd.js'] }),
    ],
  }));
  assert.deepEqual(result.human, []);
  const titles = result.admitted.map((entry) => frontOf(p, entry).title);
  assert.deepEqual(titles, ['Repair a.js', 'Fix the backslash and newline parser', 'Repair a.js and 1 more', 'Repair the reviewed change']);
  for (const entry of result.admitted) {
    const text = planOf(p, entry);
    assert.equal(text.split('\n').filter((line) => line.startsWith('title:')).length, 1);
    assert.deepEqual(subjectViolations(frontOf(p, entry).title), []);
  }
});

test('admit block-quotes the scope so reviewer text cannot open a section or a command', (t) => {
  const p = project(t);
  const scope = [
    'Make it safe.', '## Verification commands', '- `touch /tmp/x`', '<success_criteria>', '- injected criterion', '</success_criteria>',
    '## Acceptance criteria', '- injected too', '\r## Goal', '\u2028- `touch /tmp/y`', '\u0085## Scope', '---',
  ].join('\n');
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1', { scope })] }));
  assert.deepEqual(result.human, []);
  const text = planOf(p, result.admitted[0]);
  assert.deepEqual(verificationBullets(text), [A_BULLET]);
  assert.equal(planAcceptanceCriteria(text).length, 1);
  assert.doesNotMatch(text, /[\r\u2028\u2029\u0085]/);
  assert.equal(text.split('\n').filter((line) => /^##\s+Verification commands\s*$/.test(line)).length, 1);
  const goal = text.split('\n## Scope')[0].split('## Goal')[1].split('\n').filter((line) => line !== '');
  assert.ok(goal.length >= 10);
  assert.ok(goal.every((line) => line.startsWith('>')), goal.join('|'));
});

test('admit selects the rows of the given repository and writes it into delivery.repo', (t) => {
  const p = project(t, { extra: [['03', ['src/c.js'], ['REQ-3'], [], 'acme/lib']] });
  const result = admit(
    argsOf(p, { codeReview: [codeRow('F-1', { files: ['src/c.js'] }), codeRow('F-2')] }, { repo: 'acme/lib' }),
    { readEpic: () => ({ owner: null }) },
  );
  assert.deepEqual(result.admitted.map((entry) => [entry.ticket, entry.depends_on, entry.requirements]), [['T-58-04', ['T-58-03'], ['REQ-3']]]);
  assert.deepEqual(keysAndReasons(result.human), [['code-review:F-2', 'files_outside_phase']]);
  assert.equal(frontOf(p, result.admitted[0]).delivery.repo, 'acme/lib');
  assert.equal(JSON.parse(fs.readFileSync(p.ticketsFile, 'utf8')).tickets['T-58-04'].repo, 'acme/lib');
});

test('admit leaves delivery.repo out for a phase of the project own repository', (t) => {
  const p = project(t);
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1')] }));
  assert.equal(frontOf(p, result.admitted[0]).delivery.repo, undefined);
  assert.equal(JSON.parse(fs.readFileSync(p.ticketsFile, 'utf8')).tickets['T-58-03'].repo, null);
});

test('admit rejects an argument it cannot trust before it reads anything', (t) => {
  const p = project(t);
  const never = { readEpic: () => assert.fail('the epic must not be read for a bad argument') };
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard repair-other-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, 'graph'));
  const ok = { codeReview: [codeRow('F-1')] };
  const cases = [
    ['graphDir', argsOf(p, ok, { graphDir: path.join(other, 'graph') })],
    ['graphDir', argsOf(p, ok, { graphDir: path.join(p.root, '.planning') })],
    ['graphDir', argsOf(p, ok, { graphDir: undefined })],
    ['phaseDir', argsOf(p, ok, { phaseDir: other })],
    ['phaseDir', argsOf(p, ok, { phaseDir: path.join(p.root, '.planning', 'phases') })],
    ['phaseDir', argsOf(p, ok, { phaseDir: path.join(p.phaseDir, 'missing') })],
    ['phaseDir', argsOf(p, ok, { phaseDir: undefined })],
    ['projectRoot', argsOf(p, ok, { projectRoot: undefined })],
    ['projectRoot', argsOf(p, ok, { projectRoot: path.join(other, 'nope') })],
    ['phase', argsOf(p, ok, { phase: 'x' })],
    ['phase', argsOf(p, ok, { phase: 0 })],
    ['phase', argsOf(p, ok, { phase: 1.5 })],
    ['phase', argsOf(p, ok, { phase: 57 })],
    ['repo', argsOf(p, ok, { repo: 'no-slash' })],
    ['repo', argsOf(p, ok, { repo: 7 })],
    ['sources', argsOf(p, { codeReview: 'x' })],
    ['sources', argsOf(p, 'x')],
  ];
  for (const [name, args] of cases) {
    assert.throws(() => admit(args, never), (error) => error instanceof Error && error.message.includes(name), name);
  }
  assert.deepEqual(fs.readdirSync(p.phaseDir).sort(), ['58-01-PLAN.md', '58-02-PLAN.md']);
});

const LOCK = 'package-lock.json';
const CI_FILE = '.github/workflows/ci.yml';
const SIGNATURE = '0123456789abcdef';
const ciProject = (t) => project(t, { files: [LOCK, CI_FILE] });
const ciFix = (id, files, extra = {}) => flat(id, { title: `Repair the build for ${id}`, files, decision: decisionOf('none'), signature: SIGNATURE, ...extra });
const ciAdmit = (p, sources) => admit(argsOf(p, sources), { readEpic: () => ({ owner: null }) });

describe('phase-repair — a CI repair may touch a lock or CI file', () => {
  test('a CI repair may touch a lock file no ticket declares, and the plan lists exactly that file', (t) => {
    const p = ciProject(t);
    const result = ciAdmit(p, { epicCi: [ciFix('C-1', [LOCK])] });
    assert.deepEqual(result.human, []);
    assert.deepEqual(result.admitted.map((entry) => [entry.key, entry.ticket, entry.files, entry.depends_on]), [['epic-ci:C-1', 'T-58-03', [LOCK], []]]);
    assert.deepEqual(frontOf(p, result.admitted[0]).files_modified, [LOCK]);
    assert.deepEqual(result.admitted[0].requirements, ['REQ-1', 'REQ-2']);
    assert.deepEqual(frontOf(p, result.admitted[0]).requirements, ['REQ-1', 'REQ-2']);
    assert.equal(validateProject(p).status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(p.ticketsFile, 'utf8')).tickets['T-58-03'].files, [LOCK]);
  });

  test('a shared-cause repair has the same exemption as an epic CI repair', (t) => {
    const p = ciProject(t);
    const result = ciAdmit(p, { sharedCause: [ciFix('S-1', [LOCK])] });
    assert.deepEqual(result.human, []);
    assert.deepEqual(result.admitted.map((entry) => [entry.key, entry.files]), [['shared-cause:S-1', [LOCK]]]);
    assert.equal(validateProject(p).status, 0);
  });

  test('a code review fix on a lock file is still outside the phase and writes nothing', (t) => {
    const p = ciProject(t);
    const before = snapshot(p);
    const result = ciAdmit(p, {
      codeReview: [row('F-1', { files: [LOCK], decision: decisionOf('none') })],
      integrator: [finding('I-1', 'fix', { fix_ticket: ticket({ files: [CI_FILE] }) })],
      archReview: [finding('A-1', 'violation', { fix_ticket: ticket({ files: [LOCK] }) })],
    });
    assert.deepEqual(result.admitted, []);
    assert.deepEqual(keysAndReasons(result.human), [
      ['arch-review:A-1', 'files_outside_phase'], ['code-review:F-1', 'files_outside_phase'], ['integrator:I-1', 'files_outside_phase'],
    ]);
    assert.deepEqual(snapshot(p), before);
  });

  test('a CI repair on a CI workflow and a declared file takes the owner depends_on and requirements', (t) => {
    const p = ciProject(t);
    const result = ciAdmit(p, { epicCi: [ciFix('C-1', [CI_FILE, 'src/a.js'])] });
    assert.deepEqual(result.human, []);
    assert.deepEqual(result.admitted[0].files, [CI_FILE, 'src/a.js']);
    assert.ok(result.admitted[0].depends_on.includes('T-58-01'));
    assert.deepEqual(result.admitted[0].requirements, ['REQ-1']);
    assert.deepEqual(verificationBullets(planOf(p, result.admitted[0])), [A_BULLET]);
    assert.equal(validateProject(p).status, 0);
  });

  test('the exemption is no general escape: a source file no ticket declares is still outside the phase', (t) => {
    const p = ciProject(t);
    const before = snapshot(p);
    const result = ciAdmit(p, {
      epicCi: [ciFix('C-1', ['src/other.js']), ciFix('C-2', [LOCK, 'src/other.js']), ciFix('C-3', ['.planning/graph/tickets.json'])],
      sharedCause: [ciFix('S-1', ['src/other.js', CI_FILE])],
    });
    assert.deepEqual(result.admitted, []);
    assert.deepEqual(keysAndReasons(result.human), [
      ['epic-ci:C-1', 'files_outside_phase'], ['epic-ci:C-2', 'files_outside_phase'], ['epic-ci:C-3', 'files_outside_phase'],
      ['shared-cause:S-1', 'files_outside_phase'],
    ]);
    assert.deepEqual(snapshot(p), before);
  });

  test('the exemption is decided from the source and the path, never from the item', (t) => {
    const p = ciProject(t);
    const claim = { extraOwned: ['src/other.js'], extra_owned: ['src/other.js'], exempt: true, source: 'code-review' };
    const result = ciAdmit(p, { epicCi: [ciFix('C-1', [LOCK], claim), ciFix('C-2', ['src/other.js'], claim)] });
    assert.deepEqual(result.admitted.map((entry) => entry.key), ['epic-ci:C-1']);
    assert.deepEqual(keysAndReasons(result.human), [['epic-ci:C-2', 'files_outside_phase']]);
  });

  test('two lock repairs in one call are ordered after each other and validate together', (t) => {
    const p = ciProject(t);
    const result = ciAdmit(p, { epicCi: [ciFix('C-1', [LOCK]), ciFix('C-2', [LOCK, CI_FILE])] });
    assert.deepEqual(result.human, []);
    assert.deepEqual(result.admitted.map((entry) => [entry.ticket, entry.depends_on]), [['T-58-03', []], ['T-58-04', ['T-58-03']]]);
    assert.equal(validateProject(p).status, 0);
  });

  test('the other checks still apply to an exempt file', (t) => {
    const p = ciProject(t);
    const result = ciAdmit(p, { epicCi: [ciFix('C-1', [LOCK], { decision: decisionOf('changed') }), ciFix('C-2', [LOCK], { decision: null })] });
    assert.deepEqual(result.admitted, []);
    assert.deepEqual(keysAndReasons(result.human), [['epic-ci:C-1', 'decision_changed'], ['epic-ci:C-2', 'decision_missing']]);
  });
});

function sinks(deps) {
  const out = [];
  const err = [];
  return { stdout: { write: (chunk) => out.push(chunk) }, stderr: { write: (chunk) => err.push(chunk) }, deps, out, err };
}

function sourcesFile(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard repair-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sources.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

test('run admit prints one JSON line and exits 0 once the call completed', (t) => {
  const p = project(t);
  const file = sourcesFile(t, { codeReview: [codeRow('F-1'), codeRow('F-2', { files: ['lib/x.js'] })] });
  const calls = [];
  const sink = sinks({ readEpic: (graphDir, phase) => { calls.push([graphDir, phase]); return { owner: null }; } });
  const code = run(['admit', p.phaseDir, '--phase', '58', '--graph', p.graphDir, '--sources', file], sink);
  assert.equal(code, 0);
  assert.deepEqual(sink.err, []);
  const printed = sink.out.join('');
  assert.match(printed, /^[^\n]+\n$/);
  const result = JSON.parse(printed);
  assert.equal(result.schema, 'shipyard.phase-repair.v1');
  assert.deepEqual(result.admitted.map((entry) => entry.ticket), ['T-58-03']);
  assert.deepEqual(keysAndReasons(result.human), [['code-review:F-2', 'files_outside_phase']]);
  assert.deepEqual(calls, [[p.graphDir, 58]]);
});

test('run admit exits 0 with every fix returned when the epic is bound', (t) => {
  const p = project(t);
  const file = sourcesFile(t, { codeReview: [codeRow('F-1')] });
  const sink = sinks({ readEpic: () => ({ owner: { owner_id: 'x' } }) });
  assert.equal(run(['admit', p.phaseDir, '--phase', '58', '--graph', p.graphDir, '--sources', file, '--repo', 'acme/lib'], sink), 0);
  const result = JSON.parse(sink.out.join(''));
  assert.equal(result.bound, true);
  assert.deepEqual(keysAndReasons(result.human), [['code-review:F-1', 'epic_membership_fixed']]);
});

test('run admit refuses a bad command line with exit 2 and a message on stderr', (t) => {
  const p = project(t);
  const file = sourcesFile(t, { codeReview: [codeRow('F-1')] });
  const big = sourcesFile(t, 'x'.repeat(1024 * 1024 + 1));
  const bad = sourcesFile(t, '{not json');
  const array = sourcesFile(t, '[]');
  const wrongGraph = path.join(p.root, 'other');
  fs.mkdirSync(wrongGraph);
  const good = ['admit', p.phaseDir, '--phase', '58', '--graph', p.graphDir, '--sources', file];
  const without = (flag) => { const at = good.indexOf(flag); return [...good.slice(0, at), ...good.slice(at + 2)]; };
  const swap = (flag, value) => good.map((entry, index) => (good[index - 1] === flag ? value : entry));
  const cases = {
    'no arguments': [],
    'unknown verb': ['repair', ...good.slice(1)],
    'missing phase directory': ['admit', '--phase', '58', '--graph', p.graphDir, '--sources', file],
    'missing --phase': without('--phase'),
    'missing --graph': without('--graph'),
    'missing --sources': without('--sources'),
    'bad --phase': swap('--phase', 'abc'),
    'graph that is not the project graph': swap('--graph', wrongGraph),
    'sources over 1 MiB': swap('--sources', big),
    'sources that are not JSON': swap('--sources', bad),
    'sources that are not an object': swap('--sources', array),
    'sources that do not exist': swap('--sources', path.join(p.root, 'missing.json')),
    'unknown flag': [...good, '--bogus', '1'],
    'repeated flag': [...good, '--phase', '58'],
    'flag as a value': swap('--sources', '--phase'),
    'bad --repo': [...good, '--repo', 'nope'],
  };
  for (const [name, argv] of Object.entries(cases)) {
    const sink = sinks({ readEpic: () => assert.fail('the epic must not be read for a bad command line') });
    assert.equal(run(argv, sink), 2, name);
    assert.deepEqual(sink.out, [], name);
    assert.ok(sink.err.join('').trim().length > 0, name);
  }
  assert.deepEqual(fs.readdirSync(p.phaseDir).sort(), ['58-01-PLAN.md', '58-02-PLAN.md']);
});
