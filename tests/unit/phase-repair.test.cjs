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
const { computeSignature, isUnknownSignature, readCauses, recordCause, recordRepair } = require(path.join(scripts, 'failure-signature.cjs'));
const validator = path.join(scripts, 'validate-graph.cjs');
const {
  SOURCES, REASONS, ADMIT_REASONS, CI_REASONS, PDF_REASONS, HUMAN_REASONS, TITLE_MAX_BYTES, SCOPE_MAX_BYTES, FILES_MAX, PATH_MAX_BYTES,
  normalizeFiles, collect, adrLabels, classify, admit, ciFiles, ghFailure, ciCauses, run,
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
  assert.deepEqual(SOURCES, ['code-review', 'integrator', 'arch-review', 'epic-ci', 'shared-cause', 'pdf-review']);
  assert.deepEqual(REASONS, [
    'fix_ticket_incomplete', 'fix_ticket_too_large', 'files_invalid', 'files_outside_phase', 'decision_missing',
    'decision_changed', 'decision_unsure', 'adr_unresolved', 'adr_without_labels', 'label_unknown', 'adr_outdated',
    'no_fix_ticket',
  ]);
  assert.deepEqual([TITLE_MAX_BYTES, SCOPE_MAX_BYTES, FILES_MAX, PATH_MAX_BYTES], [256, 16384, 64, 512]);
  assert.ok(Object.isFrozen(SOURCES) && Object.isFrozen(REASONS));
  assert.deepEqual(ADMIT_REASONS, ['epic_membership_fixed', 'validation_failed']);
  assert.deepEqual(CI_REASONS, ['epic_ci_unreadable', 'unknown_signature', 'no_file', 'attempts_exhausted']);
  assert.deepEqual(PDF_REASONS, ['pdf_review_unknown_id', 'pdf_review_degraded', 'pdf_review_report_invalid']);
  assert.deepEqual(HUMAN_REASONS, [...REASONS, ...ADMIT_REASONS, ...CI_REASONS, ...PDF_REASONS]);
  assert.ok(Object.isFrozen(ADMIT_REASONS) && Object.isFrozen(CI_REASONS) && Object.isFrozen(HUMAN_REASONS));
  assert.equal(Object.keys(repair).sort().join(), 'ADMIT_REASONS,CI_REASONS,FILES_MAX,HUMAN_REASONS,PATH_MAX_BYTES,PDF_REASONS,REASONS,SCOPE_MAX_BYTES,SOURCES,TITLE_MAX_BYTES,admit,adrLabels,ciCauses,ciFiles,classify,collect,ghFailure,normalizeFiles,run');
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

## Acceptance criteria

- ${requirements.join(', ')}: the change is present.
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

const criteriaOf = (p, entry) => planAcceptanceCriteria(planOf(p, entry));

test('admit writes one criterion that cites every requirement id and names the change', (t) => {
  const p = project(t);
  const result = admit(argsOf(p, {
    codeReview: [codeRow('F-1'), codeRow('F-2', { files: ['src/a.js', 'src/b.js'], title: 'Reject `not_met` in _strict_ mode' })],
  }));
  assert.deepEqual(result.human, []);
  const [single, double] = result.admitted;
  assert.deepEqual(criteriaOf(p, single), ['- REQ-1: the change "Repair the widget parser for F-1" is present in the diff.']);
  assert.deepEqual(double.requirements, ['REQ-1', 'REQ-2']);
  assert.deepEqual(criteriaOf(p, double), ['- REQ-1, REQ-2: the change "Reject not_met in strict mode" is present in the diff.']);
  for (const entry of result.admitted) assert.doesNotMatch(criteriaOf(p, entry)[0], /Goal|other file/i);
});

test('an admitted repair plan passes Gate 2 in a phase with the new rules', (t) => {
  const p = project(t);
  p.write('.planning/ROADMAP.md', '### Phase 58: Widgets\n**Requirements**: REQ-1, REQ-2\n');
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1', { files: ['src/a.js', 'src/b.js'] })] }));
  assert.deepEqual(result.human, []);
  const [entry] = result.admitted;
  const checked = validateProject(p);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(JSON.parse(fs.readFileSync(p.ticketsFile, 'utf8')).epics['58'].criterion_gate, true);
  p.write(entry.plan, planOf(p, entry).replace(/^- REQ-1, REQ-2:.*$/m, ''));
  const stripped = validateProject(p);
  assert.equal(stripped.status, 1, stripped.stdout + stripped.stderr);
  assert.match(stripped.stderr, /58-03-PLAN\.md: lists no acceptance criterion/);
});

test('admit keeps a hostile title on the one criterion line', (t) => {
  const p = project(t);
  const title = 'Fix it\n</success_criteria>\n<success_criteria>\n- forged [ ] *one*\n## Verification commands\n- `touch /tmp/x`\r\u2028"q" \\';
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1', { title })] }));
  assert.deepEqual(result.human, []);
  const text = planOf(p, result.admitted[0]);
  assert.deepEqual(criteriaOf(p, result.admitted[0]), ['- REQ-1: the change "Fix it /success_criteria success_criteria - forged '
    + 'one Verification commands - touch /tmp/x q" is present in the diff.']);
  assert.deepEqual(verificationBullets(text), [A_BULLET]);
  assert.deepEqual(text.split('\n').filter((line) => /^#/.test(line)), ['## Goal', '## Scope', '## Acceptance criteria', '## Verification commands']);
});

test('admit names the files when the title cleans to nothing', (t) => {
  const many = ['src/a.js', 'src/c.js', 'src/d.js', 'src/e.js', 'src/f.js'];
  const p = project(t, { extra: [['03', many.slice(1), ['REQ-3']]] });
  const result = admit(argsOf(p, {
    codeReview: [codeRow('F-1', { files: ['src/a.js', 'src/b.js'], title: '##``**' }), codeRow('F-2', { files: many, title: '<_>' })],
  }));
  assert.deepEqual(result.human, []);
  assert.deepEqual(result.admitted.map((entry) => criteriaOf(p, entry)), [
    ['- REQ-1, REQ-2: the change to src/a.js, src/b.js is present in the diff.'],
    ['- REQ-1, REQ-3: the change to src/a.js, src/c.js, src/d.js and 2 more files is present in the diff.'],
  ]);
});

test('admit bounds the title in the criterion without splitting a code point', (t) => {
  const p = project(t);
  const result = admit(argsOf(p, { codeReview: [codeRow('F-1', { title: `a${'é'.repeat(120)}` })] }));
  assert.deepEqual(result.human, []);
  assert.deepEqual(criteriaOf(p, result.admitted[0]), [`- REQ-1: the change "a${'é'.repeat(99)}" is present in the diff.`]);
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

const E1 = 'e1'.repeat(20);
const E2 = 'e2'.repeat(20);
const H1 = 'a1'.repeat(20);
const H2 = 'b2'.repeat(20);
const STALE = 'c3'.repeat(20);
const EPIC_LOG = 'AssertionError: expected 1\n    at src/c.js:3:1\n';
const EPIC_SIG = computeSignature(EPIC_LOG, 'build').signature;
const LOCK_LOG = 'npm error in package-lock.json\nProcess completed with exit code 1.';
const LOCK_SIG = computeSignature(LOCK_LOG, 'build').signature;
const checksOf = (extra = {}) => ({ total: 2, failing: 1, pending: 0, none_reported: false, unavailable: false, ...extra });
const epicProof = (head, checks, extra = {}) => ({
  number: 400, branch: 'epic/demo', state: 'OPEN', base: 'main', landed: false,
  ...(head ? { head } : {}), ...(checks ? { checks } : {}), ...extra,
});
const mergedRow = (epic) => ({ status: 'merged', merged_into: 'epic/demo', ...(epic ? { epic_pr: epic } : {}) });
const boardOf = (epic, extra = {}) => ({
  'T-58-01': mergedRow(epic), 'T-58-02': mergedRow(epic), 'T-58-03': mergedRow(epic), ...extra,
});
const liveRow = (head, failing = 1) => ({ status: 'pr-open', head_sha: head, checks: checksOf({ failing }) });
const RED = () => boardOf(epicProof(E1, checksOf()));
const GREEN = () => epicProof(E1, checksOf({ failing: 0 }));

function readerOf(answer) {
  const calls = [];
  const read = (args) => {
    calls.push(args);
    return typeof answer === 'function' ? answer(args) : answer;
  };
  read.calls = calls;
  return read;
}

const epicLog = () => readerOf({ job: 'build', log: EPIC_LOG });
const never = (what) => () => assert.fail(`${what} must not be called`);

function ciRoute(t, { board = RED(), config = null, files = [LOCK, CI_FILE] } = {}) {
  const p = project(t, { extra: [['03', ['src/c.js'], ['REQ-3']]], files });
  if (config !== null) p.write('.planning/config.json', JSON.stringify(config));
  const setBoard = (rows) => fs.writeFileSync(path.join(p.graphDir, 'delivery-state.json'), JSON.stringify(rows));
  setBoard(board);
  return { ...p, setBoard, causesFile: path.join(p.graphDir, 'ci-causes.json') };
}

const causeCall = (p, deps = {}, extra = {}) => ciCauses(
  { projectRoot: p.root, graphDir: p.graphDir, phaseDir: p.phaseDir, phase: 58, ...extra },
  { readEpic: () => ({ owner: null }), ...deps },
);
const planFiles = (p) => fs.readdirSync(p.phaseDir).sort();
const BASE_PLANS = ['58-01-PLAN.md', '58-02-PLAN.md', '58-03-PLAN.md'];

const checkRow = (name, bucket, run, job) => ({
  name, state: bucket === 'fail' ? 'FAILURE' : 'SUCCESS', bucket, workflow: 'ci',
  link: ['https:', '', 'github.com', 'acme', 'demo', 'actions', 'runs', run, 'job', job].join('/'),
});
const withExit = (stdout) => Object.assign(new Error('Command failed: gh pr checks'), { stdout });

function ghRun({ list, log = 'log text', viewError = false }) {
  const calls = [];
  const runner = (file, args) => {
    calls.push([file, args]);
    if (args[0] === 'pr') {
      if (list instanceof Error) throw list;
      return list;
    }
    if (viewError) throw new Error('gh run view failed');
    return log;
  };
  runner.calls = calls;
  return runner;
}

describe('phase-repair — the CI cause route: ciFiles', () => {
  test('ciFiles keeps the lock and CI files the log names and the repository contains', () => {
    const present = new Set([LOCK, CI_FILE, 'src/a.js']);
    const log = `npm error in ${LOCK}\n  see "${LOCK}" and (${CI_FILE}:12:3).\n  at src/a.js:1:1\nmissing-lock/yarn.lock\n`;
    assert.deepEqual(ciFiles(log, { exists: (token) => present.has(token) }), [CI_FILE, LOCK]);
  });

  test('ciFiles returns at most four files, sorted, and nothing for an empty log', () => {
    const names = ['a/package-lock.json', 'b/package-lock.json', 'c/package-lock.json', 'd/package-lock.json', 'e/package-lock.json'];
    assert.deepEqual(ciFiles([...names].reverse().join('\n'), { exists: () => true }), names.slice(0, 4));
    assert.deepEqual(ciFiles('', { exists: () => true }), []);
    assert.deepEqual(ciFiles('nothing to see here', { exists: () => true }), []);
  });

  test('ciFiles never names a path that leaves the repository or is not exact', () => {
    const log = '../package-lock.json ../../x/package-lock.json a/../package-lock.json /abs/package-lock.json ./package-lock.json';
    assert.deepEqual(ciFiles(log, { exists: () => true }), [LOCK]);
  });

  test('ciFiles asks the repository about a bounded number of names', () => {
    const asked = [];
    const log = Array.from({ length: 500 }, (_, index) => `.github/workflows/w${index}.yml`).join(' ');
    ciFiles(log, { exists: (token) => { asked.push(token); return false; } });
    assert.ok(asked.length > 0 && asked.length <= 64, `asked ${asked.length}`);
  });

  test('ciFiles requires a function to ask the repository with', () => {
    const refusal = (error) => error instanceof TypeError && /^ciFiles: exists must be a function$/.test(error.message);
    assert.throws(() => ciFiles(LOCK), refusal);
    assert.throws(() => ciFiles(LOCK, { exists: true }), refusal);
  });
});

describe('phase-repair — the CI cause route: ghFailure', () => {
  test('ghFailure reads the failing job log from the checks of the pull request', () => {
    const runner = ghRun({ list: withExit(JSON.stringify([checkRow('lint', 'pass', 55, 70), checkRow('build', 'fail', 55, 77)])) });
    assert.deepEqual(ghFailure({ pr: 400, repo: 'acme/demo' }, runner), { job: 'build', log: 'log text' });
    assert.deepEqual(runner.calls, [
      ['gh', ['pr', 'checks', '400', '--repo', 'acme/demo', '--json', 'name,state,bucket,link,workflow']],
      ['gh', ['run', 'view', '55', '--job', '77', '--log-failed', '--repo', 'acme/demo']],
    ]);
  });

  test('ghFailure leaves out --repo when the project has no other repository', () => {
    const runner = ghRun({ list: JSON.stringify([checkRow('build', 'fail', 55, 77)]) });
    assert.deepEqual(ghFailure({ pr: 400, repo: null }, runner), { job: 'build', log: 'log text' });
    assert.deepEqual(runner.calls.map(([, args]) => args.includes('--repo')), [false, false]);
    const second = runner.calls[1][1];
    for (const part of ['55', '--job', '77', '--log-failed']) assert.ok(second.includes(part), part);
  });

  test('ghFailure answers null for every answer it cannot use', () => {
    const noLink = { ...checkRow('build', 'fail', 55, 77), link: 'https://example.invalid/x' };
    const cases = {
      'a failing row without a recognizable link': ghRun({ list: JSON.stringify([noLink]) }),
      'a row with no link at all': ghRun({ list: JSON.stringify([{ name: 'build', bucket: 'fail' }]) }),
      'an empty list': ghRun({ list: '[]' }),
      'a list of passing rows': ghRun({ list: JSON.stringify([checkRow('build', 'pass', 55, 77)]) }),
      'a thrown error without stdout': ghRun({ list: new Error('gh: not found') }),
      'output that is not JSON': ghRun({ list: 'HTTP 502' }),
      'output that is not a list': ghRun({ list: '{"message":"rate limited"}' }),
      'a failing run view': ghRun({ list: JSON.stringify([checkRow('build', 'fail', 55, 77)]), viewError: true }),
    };
    for (const [name, runner] of Object.entries(cases)) assert.equal(ghFailure({ pr: 400, repo: null }, runner), null, name);
  });

  test('ghFailure keeps the last 200000 characters of the log', () => {
    const runner = ghRun({ list: JSON.stringify([checkRow('build', 'fail', 55, 77)]), log: `${'a'.repeat(100000)}${'b'.repeat(200000)}` });
    const result = ghFailure({ pr: 400, repo: null }, runner);
    assert.equal(result.log, 'b'.repeat(200000));
  });

  test('ghFailure reads the first failing row by name and never the pdf-review row', () => {
    const rows = [checkRow('zeta', 'fail', 56, 78), checkRow('pdf-review', 'fail', 50, 60), checkRow('build', 'fail', 55, 77)];
    const runner = ghRun({ list: JSON.stringify(rows) });
    assert.deepEqual(ghFailure({ pr: 400, repo: null }, runner), { job: 'build', log: 'log text' });
    const view = runner.calls[1][1];
    assert.ok(view.includes('55') && !view.includes('50'));
    const only = ghRun({ list: JSON.stringify([checkRow('PDF-Review', 'fail', 50, 60), checkRow('lint', 'pass', 55, 70)]) });
    assert.equal(ghFailure({ pr: 400, repo: null }, only), null);
    assert.equal(only.calls.length, 1);
  });

  test('ghFailure refuses a pull request number or repository it cannot pass to gh', () => {
    for (const bad of [{ pr: 0, repo: null }, { pr: 'x', repo: null }, { pr: 1.5, repo: null }, { pr: 4, repo: '--json' }, { pr: 4, repo: 'no-slash' }]) {
      assert.throws(
        () => ghFailure(bad, ghRun({ list: '[]' })),
        (error) => error instanceof TypeError && /^ghFailure: (pr|repo) must be /.test(error.message),
        JSON.stringify(bad),
      );
    }
  });
});

describe('phase-repair — the CI cause route: ciCauses', () => {
  test('a red epic pull request becomes one repair ticket for the failing file', (t) => {
    const p = ciRoute(t);
    const reader = epicLog();
    const result = causeCall(p, { readFailure: reader });
    assert.equal(result.schema, 'shipyard.phase-repair.v1');
    assert.equal(result.phase, 58);
    assert.deepEqual(result.epic, { state: 'red', pr: 400, head: E1 });
    assert.deepEqual(reader.calls, [{ pr: 400, repo: null }]);
    assert.deepEqual([result.human, result.waiting], [[], []]);
    assert.deepEqual(
      result.admitted.map((entry) => [entry.key, entry.ticket, entry.files, entry.depends_on, entry.requirements]),
      [[`epic-ci:${EPIC_SIG}`, 'T-58-04', ['src/c.js'], ['T-58-03'], ['REQ-3']]],
    );
    assert.equal(result.admitted[0].plan, `${PHASE_REL}/58-04-PLAN.md`);
    assert.deepEqual(frontOf(p, result.admitted[0]).files_modified, ['src/c.js']);
    assert.equal(frontOf(p, result.admitted[0]).title, `Repair CI ${EPIC_SIG.slice(0, 8)} attempt 1 in c.js`);
    assert.match(planOf(p, result.admitted[0]), /AssertionError/);
    assert.match(planOf(p, result.admitted[0]), /epic pull request/);
    assert.deepEqual(readCauses(p.graphDir)[EPIC_SIG], {
      file: 'src/c.js', error_class: 'AssertionError', base: { pr: 400, head: E1 }, tickets: {}, repair: { attempts: 1, tickets: ['T-58-04'] },
    });
    assert.equal(validateProject(p).status, 0);
  });

  test('while the repair ticket of a cause is not merged nothing is read and nothing is opened', (t) => {
    const p = ciRoute(t);
    causeCall(p, { readFailure: epicLog() });
    const listing = planFiles(p);
    for (const [name, board] of [['pr-open', { ...RED(), 'T-58-04': { status: 'pr-open' } }], ['no state row', RED()]]) {
      p.setBoard(board);
      const result = causeCall(p, { readFailure: never('readFailure'), readEpic: never('readEpic') });
      assert.deepEqual(result.admitted, [], name);
      assert.deepEqual(result.human, [], name);
      assert.deepEqual(result.waiting, [{ key: `epic-ci:${EPIC_SIG}`, reason: 'repair_in_flight' }], name);
      assert.deepEqual(result.epic, { state: 'red', pr: 400, head: E1 }, name);
      assert.deepEqual(planFiles(p), listing, name);
      assert.equal(readCauses(p.graphDir)[EPIC_SIG].repair.attempts, 1, name);
    }
  });

  test('a repair that merged and left the epic red opens the next one and counts it', (t) => {
    const p = ciRoute(t);
    causeCall(p, { readFailure: epicLog() });
    const second = epicProof(E2, checksOf());
    p.setBoard(boardOf(second, { 'T-58-04': mergedRow(second) }));
    const reader = epicLog();
    const result = causeCall(p, { readFailure: reader });
    assert.deepEqual(result.epic, { state: 'red', pr: 400, head: E2 });
    assert.equal(reader.calls.length, 1);
    assert.deepEqual(result.admitted.map((entry) => [entry.ticket, entry.depends_on]), [['T-58-05', ['T-58-03', 'T-58-04']]]);
    assert.equal(frontOf(p, result.admitted[0]).title, `Repair CI ${EPIC_SIG.slice(0, 8)} attempt 2 in c.js`);
    const cause = readCauses(p.graphDir)[EPIC_SIG];
    assert.deepEqual(cause.base, { pr: 400, head: E2 });
    assert.deepEqual(cause.repair, { attempts: 2, tickets: ['T-58-04', 'T-58-05'] });
    const checked = validateProject(p);
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  });

  test('at the attempt bound the cause goes to the human and nothing is written', (t) => {
    const p = ciRoute(t);
    causeCall(p, { readFailure: epicLog() });
    const second = epicProof(E2, checksOf());
    p.setBoard(boardOf(second, { 'T-58-04': mergedRow(second) }));
    const listing = planFiles(p);
    const result = causeCall(p, { readFailure: epicLog() }, { maxAttempts: 1 });
    assert.deepEqual(result.admitted, []);
    assert.deepEqual(keysAndReasons(result.human), [[`epic-ci:${EPIC_SIG}`, 'attempts_exhausted']]);
    const [item] = result.human;
    assert.deepEqual(Object.keys(item).sort(), ['id', 'key', 'reason', 'source', 'summary']);
    assert.deepEqual([item.source, item.id], ['epic-ci', EPIC_SIG]);
    assert.match(item.summary, /^[^\n]{1,300}$/);
    assert.ok(HUMAN_REASONS.includes(item.reason));
    assert.deepEqual(planFiles(p), listing);
    assert.equal(readCauses(p.graphDir)[EPIC_SIG].repair.attempts, 1);
  });

  test('the attempt budget is read from max_attempts of the project config when none is given', (t) => {
    const p = ciRoute(t, { config: { pipeline: { max_attempts: 1 } } });
    causeCall(p, { readFailure: epicLog() });
    const second = epicProof(E2, checksOf());
    p.setBoard(boardOf(second, { 'T-58-04': mergedRow(second) }));
    const result = causeCall(p, { readFailure: epicLog() });
    assert.deepEqual(keysAndReasons(result.human), [[`epic-ci:${EPIC_SIG}`, 'attempts_exhausted']]);
    assert.deepEqual(result.admitted, []);
  });

  test('without a config the budget is five repair tickets per cause', (t) => {
    const p = ciRoute(t);
    const mergedRepairs = [];
    for (let round = 1; round <= 6; round += 1) {
      const proof = epicProof(String(round).repeat(40), checksOf());
      p.setBoard(boardOf(proof, Object.fromEntries(mergedRepairs.map((id) => [id, mergedRow(proof)]))));
      const result = causeCall(p, { readFailure: epicLog() });
      if (round <= 5) {
        assert.equal(result.admitted.length, 1, `round ${round}`);
        mergedRepairs.push(result.admitted[0].ticket);
      } else {
        assert.deepEqual(keysAndReasons(result.human), [[`epic-ci:${EPIC_SIG}`, 'attempts_exhausted']]);
        assert.deepEqual(result.admitted, []);
      }
    }
    assert.equal(readCauses(p.graphDir)[EPIC_SIG].repair.attempts, 5);
  });

  test('a failure that names a lock file the repository holds is repaired through that file', (t) => {
    const p = ciRoute(t);
    const result = causeCall(p, { readFailure: readerOf({ job: 'build', log: LOCK_LOG }) });
    assert.deepEqual(result.human, []);
    assert.deepEqual(result.admitted.map((entry) => [entry.key, entry.files]), [[`epic-ci:${LOCK_SIG}`, [LOCK]]]);
    assert.deepEqual(frontOf(p, result.admitted[0]).files_modified, [LOCK]);
    assert.equal(validateProject(p).status, 0);
  });

  test('the failing source file and the lock and CI files the log names are repaired together', (t) => {
    const p = ciRoute(t);
    const log = `${EPIC_LOG}npm error in ${LOCK}\nsee ${CI_FILE} and missing/yarn.lock\n`;
    const signature = computeSignature(log, 'build').signature;
    const result = causeCall(p, { readFailure: readerOf({ job: 'build', log }) });
    assert.deepEqual(result.human, []);
    assert.deepEqual(result.admitted.map((entry) => [entry.key, entry.files]), [[`epic-ci:${signature}`, [CI_FILE, LOCK, 'src/c.js']]]);
  });

  test('a lock file the repository does not hold is never named', (t) => {
    const p = ciRoute(t, { files: [] });
    const result = causeCall(p, { readFailure: readerOf({ job: 'build', log: `${EPIC_LOG}npm error in ${LOCK}\n` }) });
    assert.deepEqual(result.admitted.map((entry) => entry.files), [['src/c.js']]);
  });

  test('a known failure that names no usable file goes to the human and opens nothing', (t) => {
    const p = ciRoute(t, { files: [] });
    fs.symlinkSync(path.join(p.root, 'app.js'), path.join(p.root, LOCK));
    fs.mkdirSync(path.join(p.root, '.github', 'workflows'), { recursive: true });
    const logs = [
      'AssertionError: boom without any file\n',
      `${LOCK_LOG}\nmissing-lock/yarn.lock\n`,
      `${LOCK_LOG}\nsee .github/workflows\n`,
    ];
    for (const log of logs) {
      const signature = computeSignature(log, 'build').signature;
      assert.equal(isUnknownSignature(signature), false);
      const result = causeCall(p, { readFailure: readerOf({ job: 'build', log }) });
      assert.deepEqual(result.admitted, [], log);
      assert.deepEqual(keysAndReasons(result.human), [[`epic-ci:${signature}`, 'no_file']], log);
      assert.equal(readCauses(p.graphDir)[signature].repair.attempts, 0, log);
    }
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('a failure nobody could read is returned to the human and recorded nowhere', (t) => {
    const p = ciRoute(t);
    const unreadable = (what, reader) => {
      const result = causeCall(p, { readFailure: reader });
      assert.deepEqual(result.admitted, [], what);
      assert.deepEqual(keysAndReasons(result.human), [['epic-ci:400', 'epic_ci_unreadable']], what);
      assert.deepEqual(result.epic, { state: 'red', pr: 400, head: E1 }, what);
      assert.equal(fs.existsSync(p.causesFile), false, what);
    };
    unreadable('null', readerOf(null));
    unreadable('a throwing reader', readerOf(() => { throw new Error('gh is gone'); }));
    unreadable('an answer without a log', readerOf({ job: 'build' }));
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('a log that signs as unknown is returned to the human and recorded nowhere', (t) => {
    const p = ciRoute(t);
    const log = 'something odd happened\n';
    assert.ok(isUnknownSignature(computeSignature(log, 'build').signature));
    const result = causeCall(p, { readFailure: readerOf({ job: 'build', log }) });
    assert.deepEqual(result.admitted, []);
    assert.deepEqual(keysAndReasons(result.human), [['epic-ci:400', 'unknown_signature']]);
    assert.equal(fs.existsSync(p.causesFile), false);
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('checks that are unavailable, still running or missing open no repair and say so', (t) => {
    const p = ciRoute(t);
    const cases = [
      ['unavailable', epicProof(E1, checksOf({ failing: 0, unavailable: true })), 'unreadable', E1, 'epic_checks_unavailable'],
      ['no checks key', epicProof(E1, null), 'unreadable', E1, 'epic_checks_unavailable'],
      ['no head', epicProof(null, checksOf()), 'unreadable', null, 'epic_checks_unavailable'],
      ['pending', epicProof(E1, checksOf({ failing: 0, pending: 1 })), 'running', E1, 'epic_checks_running'],
      ['failing while pending', epicProof(E1, checksOf({ failing: 1, pending: 1 })), 'running', E1, 'epic_checks_running'],
    ];
    for (const [name, proof, state, head, reason] of cases) {
      p.setBoard(boardOf(proof));
      const result = causeCall(p, { readFailure: never('readFailure'), readEpic: never('readEpic') });
      assert.deepEqual(result.epic, { state, pr: 400, head }, name);
      assert.deepEqual(result.waiting, [{ key: 'epic-ci:400', reason }], name);
      assert.deepEqual([result.admitted, result.human], [[], []], name);
    }
    assert.equal(fs.existsSync(p.causesFile), false);
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('a green epic or no open epic opens no repair and calls nothing', (t) => {
    const p = ciRoute(t);
    const cases = [
      ['green', boardOf(GREEN()), { state: 'green', pr: 400, head: E1 }],
      ['no checks reported', boardOf(epicProof(E1, checksOf({ total: 0, failing: 0, none_reported: true }))), { state: 'green', pr: 400, head: E1 }],
      ['no epic proof', boardOf(null), { state: 'none', pr: null, head: null }],
      ['merged epic', boardOf(epicProof(null, null, { state: 'MERGED', landed: true })), { state: 'none', pr: null, head: null }],
    ];
    for (const [name, board, epic] of cases) {
      p.setBoard(board);
      const result = causeCall(p, { readFailure: never('readFailure'), readEpic: never('readEpic') });
      assert.deepEqual(result.epic, epic, name);
      assert.deepEqual([result.admitted, result.human, result.waiting], [[], [], []], name);
    }
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('the epic is the open pull request with the highest number, and the smaller ticket on a tie', (t) => {
    const p = ciRoute(t);
    const older = epicProof(E2, checksOf({ failing: 0 }), { number: 399 });
    p.setBoard({ 'T-58-01': mergedRow(older), 'T-58-02': mergedRow(epicProof(E1, checksOf())), 'T-58-03': mergedRow() });
    assert.deepEqual(causeCall(p, { readFailure: epicLog() }, { maxAttempts: 1 }).epic, { state: 'red', pr: 400, head: E1 });
    const tied = epicProof(E2, checksOf({ failing: 0 }));
    p.setBoard({ 'T-58-01': mergedRow(tied), 'T-58-02': mergedRow(epicProof(E1, checksOf())), 'T-58-03': mergedRow() });
    assert.deepEqual(causeCall(p, { readFailure: never('readFailure') }).epic, { state: 'green', pr: 400, head: E2 });
  });

  test('a green epic and an absent epic retire the recorded base failure and keep the rest', (t) => {
    const p = ciRoute(t);
    const base = (head) => recordCause(p.graphDir, {
      signature: SIGNATURE, ticket: 'T-58-01', head: H1, file: 'src/c.js', error_class: 'AssertionError', base: { pr: 400, head },
    });
    for (const [name, board] of [['green', boardOf(GREEN())], ['absent', boardOf(null)]]) {
      base(E1);
      recordRepair(p.graphDir, { signature: SIGNATURE, ticket: 'T-58-09' });
      p.setBoard(board);
      causeCall(p, { readFailure: never('readFailure'), readEpic: never('readEpic') });
      const cause = readCauses(p.graphDir)[SIGNATURE];
      assert.equal(cause.base, null, name);
      assert.deepEqual(Object.keys(cause.tickets), ['T-58-01'], name);
      assert.deepEqual(cause.repair, { attempts: 1, tickets: ['T-58-09'] }, name);
    }
  });

  test('a running or unreadable epic keeps the recorded base failure', (t) => {
    const p = ciRoute(t, { board: boardOf(epicProof(E1, checksOf({ failing: 0, pending: 1 }))) });
    recordCause(p.graphDir, { signature: SIGNATURE, ticket: null, head: null, file: 'src/c.js', error_class: 'AssertionError', base: { pr: 400, head: E1 } });
    causeCall(p, { readFailure: never('readFailure') });
    assert.deepEqual(readCauses(p.graphDir)[SIGNATURE].base, { pr: 400, head: E1 });
  });

  test('a red epic at another head replaces the base failure of an older cause', (t) => {
    const p = ciRoute(t, { board: boardOf(epicProof(E2, checksOf())) });
    recordCause(p.graphDir, { signature: SIGNATURE, ticket: 'T-58-01', head: H1, file: 'src/c.js', error_class: 'AssertionError', base: { pr: 400, head: E1 } });
    const result = causeCall(p, { readFailure: epicLog() });
    const causes = readCauses(p.graphDir);
    assert.equal(causes[SIGNATURE].base, null);
    assert.deepEqual(causes[EPIC_SIG].base, { pr: 400, head: E2 });
    assert.equal(result.admitted.length, 1);
  });

  test('a base failure at the epic head that the new read does not confirm opens nothing', (t) => {
    const p = ciRoute(t);
    recordCause(p.graphDir, { signature: SIGNATURE, ticket: null, head: null, file: 'src/c.js', error_class: 'AssertionError', base: { pr: 400, head: E1 } });
    const result = causeCall(p, { readFailure: epicLog() });
    assert.deepEqual(result.admitted.map((entry) => entry.key), [`epic-ci:${EPIC_SIG}`]);
    assert.equal(readCauses(p.graphDir)[SIGNATURE].repair.attempts, 0);
  });

  const recordSiblings = (p, signature = EPIC_SIG) => {
    for (const [id, head] of [['T-58-01', H1], ['T-58-02', H2]]) {
      recordCause(p.graphDir, { signature, ticket: id, head, file: 'src/c.js', error_class: 'AssertionError', base: null });
    }
  };
  const siblingBoard = (extra = {}) => ({ 'T-58-01': liveRow(H1), 'T-58-02': liveRow(H2), 'T-58-03': mergedRow(GREEN()), ...extra });

  test('tickets that fail with one recorded shared cause get one repair ticket for the failing file', (t) => {
    const p = ciRoute(t, { board: siblingBoard() });
    recordSiblings(p);
    const reader = readerOf(() => assert.fail('the epic log must not be read for a green epic'));
    const result = causeCall(p, { readFailure: reader });
    assert.deepEqual(result.epic, { state: 'green', pr: 400, head: E1 });
    assert.deepEqual(reader.calls, []);
    assert.deepEqual(result.human, []);
    assert.deepEqual(result.admitted.map((entry) => [entry.key, entry.ticket, entry.files]), [[`shared-cause:${EPIC_SIG}`, 'T-58-04', ['src/c.js']]]);
    assert.match(planOf(p, result.admitted[0]), /2 tickets/);
    const cause = readCauses(p.graphDir)[EPIC_SIG];
    assert.deepEqual(cause.repair, { attempts: 1, tickets: ['T-58-04'] });
    assert.equal(cause.base, null);
    const again = causeCall(p, { readFailure: never('readFailure'), readEpic: never('readEpic') });
    assert.deepEqual(again.admitted, []);
    assert.deepEqual(again.waiting, [{ key: `shared-cause:${EPIC_SIG}`, reason: 'repair_in_flight' }]);
    assert.equal(readCauses(p.graphDir)[EPIC_SIG].repair.attempts, 1);
    assert.deepEqual(planFiles(p), [...BASE_PLANS, '58-04-PLAN.md']);
  });

  test('a ticket whose head moved is not live, and one live ticket is enough', (t) => {
    const p = ciRoute(t, { board: siblingBoard({ 'T-58-01': liveRow(STALE), 'T-58-02': liveRow(H2, 0) }) });
    recordSiblings(p);
    const none = causeCall(p, { readFailure: never('readFailure'), readEpic: never('readEpic') });
    assert.deepEqual([none.admitted, none.human, none.waiting], [[], [], []]);
    assert.deepEqual(planFiles(p), BASE_PLANS);
    p.setBoard(siblingBoard({ 'T-58-01': liveRow(STALE) }));
    const one = causeCall(p, { readFailure: never('readFailure') });
    assert.deepEqual(one.admitted.map((entry) => entry.key), [`shared-cause:${EPIC_SIG}`]);
  });

  test('a shared cause is bounded by the same attempt budget', (t) => {
    const p = ciRoute(t, { board: siblingBoard() });
    recordSiblings(p);
    causeCall(p, { readFailure: never('readFailure') });
    p.setBoard(siblingBoard({ 'T-58-04': mergedRow() }));
    const result = causeCall(p, { readFailure: never('readFailure') }, { maxAttempts: 1 });
    assert.deepEqual(keysAndReasons(result.human), [[`shared-cause:${EPIC_SIG}`, 'attempts_exhausted']]);
    assert.deepEqual(result.admitted, []);
  });

  test('a bound epic returns the repair as the admission reason and counts nothing', (t) => {
    const p = ciRoute(t);
    const result = causeCall(p, { readFailure: epicLog(), readEpic: () => ({ owner: {} }) });
    assert.deepEqual(result.admitted, []);
    assert.deepEqual(keysAndReasons(result.human), [[`epic-ci:${EPIC_SIG}`, 'epic_membership_fixed']]);
    assert.deepEqual(readCauses(p.graphDir)[EPIC_SIG].repair, { attempts: 0, tickets: [] });
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('a file no ticket of the phase owns is returned by admission and counts nothing', (t) => {
    const p = ciRoute(t);
    const log = 'AssertionError: expected 1\n    at src/other.js:3:1\n';
    const signature = computeSignature(log, 'build').signature;
    const result = causeCall(p, { readFailure: readerOf({ job: 'build', log }) });
    assert.deepEqual(result.admitted, []);
    assert.deepEqual(keysAndReasons(result.human), [[`epic-ci:${signature}`, 'files_outside_phase']]);
    assert.deepEqual(readCauses(p.graphDir)[signature].repair, { attempts: 0, tickets: [] });
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('every reason a human item carries is one the module names', (t) => {
    const p = ciRoute(t);
    const reasons = new Set();
    for (const reader of [readerOf(null), readerOf({ job: 'build', log: 'something odd happened\n' }), readerOf({ job: 'build', log: 'AssertionError: x\n' })]) {
      for (const item of causeCall(p, { readFailure: reader }).human) reasons.add(item.reason);
    }
    assert.deepEqual([...reasons].sort(), ['epic_ci_unreadable', 'no_file', 'unknown_signature']);
    for (const reason of reasons) assert.ok(CI_REASONS.includes(reason) && HUMAN_REASONS.includes(reason));
  });

  test('ciCauses rejects an argument it cannot trust before it reads anything', (t) => {
    const p = ciRoute(t);
    const deps = { readFailure: never('readFailure'), readEpic: never('readEpic') };
    const cases = [
      ['arguments', null],
      ['projectRoot', { projectRoot: 'relative' }],
      ['graphDir', { graphDir: path.join(p.root, 'elsewhere') }],
      ['phaseDir', { phaseDir: p.root }],
      ['phase', { phase: 57 }],
      ['phase', { phase: 0 }],
      ['repo', { repo: 'no-slash' }],
      ['maxAttempts', { maxAttempts: 0 }],
      ['maxAttempts', { maxAttempts: 1.5 }],
      ['maxAttempts', { maxAttempts: '3' }],
    ];
    for (const [name, extra] of cases) {
      const args = extra === null ? null : { projectRoot: p.root, graphDir: p.graphDir, phaseDir: p.phaseDir, phase: 58, ...extra };
      assert.throws(() => ciCauses(args, deps), (error) => error instanceof Error && error.message.includes(name) && error.message.startsWith('ci-causes:'), name);
    }
    assert.equal(fs.existsSync(p.causesFile), false);
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('ciCauses refuses to guess when a record cannot be read', (t) => {
    const p = ciRoute(t);
    fs.writeFileSync(p.causesFile, '{');
    assert.throws(() => causeCall(p, { readFailure: epicLog() }), /ci-causes\.json/);
    fs.rmSync(p.causesFile);
    fs.writeFileSync(path.join(p.graphDir, 'delivery-state.json'), '[');
    assert.throws(() => causeCall(p, { readFailure: never('readFailure') }), /delivery-state\.json/);
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('a repair counted for an admitted ticket survives a second reader of the record', (t) => {
    const p = ciRoute(t);
    const result = causeCall(p, { readFailure: epicLog() });
    const [entry] = result.admitted;
    assert.deepEqual(recordRepair(p.graphDir, { signature: EPIC_SIG, ticket: entry.ticket }), { attempts: 1, tickets: [entry.ticket] });
  });
});

describe('phase-repair — the CI cause route: the ci-causes verb', () => {
  const verb = (p, ...rest) => ['ci-causes', p.phaseDir, '--phase', '58', '--graph', p.graphDir, ...rest];

  test('run ci-causes prints one JSON line and exits 0 once the call completed', (t) => {
    const p = ciRoute(t);
    const reader = epicLog();
    const sink = sinks({ readEpic: () => ({ owner: null }), readFailure: reader });
    assert.equal(run(verb(p, '--max-attempts', '2'), sink), 0);
    assert.deepEqual(sink.err, []);
    const printed = sink.out.join('');
    assert.match(printed, /^[^\n]+\n$/);
    const result = JSON.parse(printed);
    assert.equal(result.schema, 'shipyard.phase-repair.v1');
    assert.deepEqual(result.epic, { state: 'red', pr: 400, head: E1 });
    assert.deepEqual(result.admitted.map((entry) => entry.ticket), ['T-58-04']);
    assert.deepEqual(reader.calls, [{ pr: 400, repo: null }]);
  });

  test('run ci-causes exits 0 with the item returned when nothing could be done', (t) => {
    const p = ciRoute(t);
    const sink = sinks({ readEpic: () => ({ owner: null }), readFailure: readerOf(null) });
    assert.equal(run(verb(p), sink), 0);
    assert.deepEqual(keysAndReasons(JSON.parse(sink.out.join('')).human), [['epic-ci:400', 'epic_ci_unreadable']]);
  });

  test('run ci-causes refuses a bad command line with exit 2 and a message on stderr', (t) => {
    const p = ciRoute(t);
    const wrongGraph = path.join(p.root, 'other');
    fs.mkdirSync(wrongGraph);
    const good = verb(p);
    const without = (flag) => { const at = good.indexOf(flag); return [...good.slice(0, at), ...good.slice(at + 2)]; };
    const swap = (flag, value) => good.map((entry, index) => (good[index - 1] === flag ? value : entry));
    const cases = {
      'missing phase directory': ['ci-causes', '--phase', '58', '--graph', p.graphDir],
      'missing --phase': without('--phase'),
      'missing --graph': without('--graph'),
      'bad --phase': swap('--phase', 'abc'),
      'graph that is not the project graph': swap('--graph', wrongGraph),
      'zero --max-attempts': [...good, '--max-attempts', '0'],
      'fractional --max-attempts': [...good, '--max-attempts', '1.5'],
      'text --max-attempts': [...good, '--max-attempts', 'many'],
      'flag as a value': [...good, '--max-attempts', '--repo'],
      'bad --repo': [...good, '--repo', 'nope'],
      'a flag of the other verb': [...good, '--sources', 'x.json'],
      'unknown flag': [...good, '--bogus', '1'],
      'repeated flag': [...good, '--phase', '58'],
    };
    for (const [name, argv] of Object.entries(cases)) {
      const sink = sinks({ readEpic: never('readEpic'), readFailure: never('readFailure') });
      assert.equal(run(argv, sink), 2, name);
      assert.deepEqual(sink.out, [], name);
      assert.ok(sink.err.join('').trim().length > 0, name);
    }
    assert.equal(fs.existsSync(p.causesFile), false);
    assert.deepEqual(planFiles(p), BASE_PLANS);
  });

  test('run ci-causes exits 1 with a message naming the record it could not read', (t) => {
    const p = ciRoute(t);
    fs.writeFileSync(p.causesFile, '{');
    const sink = sinks({ readEpic: () => ({ owner: null }), readFailure: epicLog() });
    assert.equal(run(verb(p), sink), 1);
    assert.deepEqual(sink.out, []);
    assert.match(sink.err.join(''), /^phase-repair: .*ci-causes\.json/);
  });

  test('run still refuses an unknown verb and names both verbs', (t) => {
    const p = ciRoute(t);
    const sink = sinks({});
    assert.equal(run(['repair', ...verb(p).slice(1)], sink), 2);
    assert.match(sink.err.join(''), /admit/);
    assert.match(sink.err.join(''), /ci-causes/);
  });
});

describe('phase-repair — the pdf-review source', () => {
  const cleanReport = (ids = ['P-1']) => ({
    findings: ids.map((id) => ({ id, file: 'src/a.js', line: 1, title: `finding ${id}` })),
    open_questions: [], pre_existing: [], immaterial: [], sources: { expected: 3, reported: 3, degraded: [] },
  });
  const item = (id, extra = {}) => ({ id, fix_ticket: ticket({ files: ['src/a.js'], title: `Repair the widget parser for ${id}`, ...extra }) });
  const gather = (items, report) => collect({ pdfReview: items, pdfReviewReport: report });
  const reasonsOf = (result) => result.human.map((entry) => [entry.key, entry.reason]);

  test('an item whose id is in the report becomes a pdf-review fix', () => {
    const result = gather([item('P-1')], cleanReport());
    assert.deepEqual(result.human, []);
    assert.equal(result.fixes.length, 1);
    const [fix] = result.fixes;
    assert.deepEqual([fix.source, fix.key, fix.id, fix.signature], ['pdf-review', 'pdf-review:P-1', 'P-1', null]);
    assert.deepEqual(fix.files, ['src/a.js']);
  });

  test('an id missing from the findings is a human item and no fix', () => {
    const result = gather([item('P-9')], cleanReport());
    assert.deepEqual(result.fixes, []);
    assert.deepEqual(reasonsOf(result), [['pdf-review:P-9', 'pdf_review_unknown_id']]);
    assert.match(result.human[0].summary, /P-9/);
  });

  test('a degraded run turns every item into pdf_review_degraded', () => {
    const states = [
      { expected: 3, reported: 2, degraded: ['gemini'] }, { expected: 3, reported: 3, degraded: ['x'] },
      { expected: 0, reported: 0, degraded: [] }, { expected: '3', reported: '3', degraded: [] },
      { expected: -1, reported: -1, degraded: [] }, { expected: 3, reported: 3, degraded: 'x' }, null,
    ];
    for (const sources of states) {
      const report = { ...cleanReport(['P-1', 'P-2']), sources };
      const result = gather([item('P-1'), item('P-2')], report);
      assert.deepEqual(result.fixes, [], JSON.stringify(sources));
      assert.deepEqual(reasonsOf(result), [['pdf-review:P-1', 'pdf_review_degraded'], ['pdf-review:P-2', 'pdf_review_degraded']]);
    }
  });

  test('a report that is not an object or has no findings array is invalid for each item', () => {
    for (const report of [null, [], 'x', {}, { findings: {} }, undefined]) {
      const result = gather([item('P-1')], report);
      assert.deepEqual(result.fixes, []);
      assert.deepEqual(reasonsOf(result), [['pdf-review:P-1', 'pdf_review_report_invalid']]);
    }
  });

  test('no items yields nothing for any report', () => {
    for (const report of [null, cleanReport(), { sources: null }]) assert.deepEqual(gather([], report), { fixes: [], human: [] });
    assert.deepEqual(collect({}), { fixes: [], human: [] });
  });

  test('an incomplete or oversized fix_ticket gives the earlier reasons', () => {
    const report = cleanReport(['P-1', 'P-2', 'P-3']);
    const result = gather([
      { id: 'P-1', fix_ticket: ticket({ title: '' }) },
      item('P-2', { scope: 'x'.repeat(SCOPE_MAX_BYTES + 1) }),
      item('P-3', { files: ['../x'] }),
    ], report);
    assert.deepEqual(result.fixes, []);
    assert.deepEqual(reasonsOf(result), [
      ['pdf-review:P-1', 'fix_ticket_incomplete'], ['pdf-review:P-2', 'fix_ticket_too_large'], ['pdf-review:P-3', 'files_invalid'],
    ]);
  });

  test('a repeated id keeps the first, and a non-array list throws', () => {
    const result = gather([item('P-1', { title: 'First repair title' }), item('P-1', { title: 'Second repair title' })], cleanReport());
    assert.deepEqual(result.fixes.map((fix) => fix.title), ['First repair title']);
    assert.throws(() => collect({ pdfReview: {} }), TypeError);
  });

  test('admit writes a plan for a clean report and sends the rest to the human', (t) => {
    const p = project(t);
    const sources = {
      pdfReviewReport: cleanReport(['P-1', 'P-2', 'P-3']),
      pdfReview: [
        item('P-1', { decision: decisionOf('none') }),
        item('P-2', { decision: decisionOf('unsure') }),
        item('P-3', { files: ['lib/x.js'] }),
      ],
    };
    const result = admit(argsOf(p, sources), { readEpic: () => ({ owner: null }) });
    assert.deepEqual(result.admitted.map((entry) => entry.key), ['pdf-review:P-1']);
    assert.deepEqual(keysAndReasons(result.human), [['pdf-review:P-2', 'decision_unsure'], ['pdf-review:P-3', 'files_outside_phase']]);
    const [entry] = result.admitted;
    assert.deepEqual(entry.files, ['src/a.js']);
    assert.deepEqual(entry.requirements, ['REQ-1']);
    assert.ok(fs.existsSync(path.join(p.root, entry.plan)));
  });

  test('admit returns epic_membership_fixed for a pdf-review fix when the epic is bound', (t) => {
    const p = project(t);
    const sources = { pdfReviewReport: cleanReport(), pdfReview: [item('P-1')] };
    const result = admit(argsOf(p, sources), { readEpic: () => ({ owner: { owner_id: 'x' } }) });
    assert.equal(result.bound, true);
    assert.deepEqual(keysAndReasons(result.human), [['pdf-review:P-1', 'epic_membership_fixed']]);
  });

  describe('the command line', () => {
    const reportFile = (t, content) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard repair-pdf-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const file = path.join(dir, 'report.json');
      fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
      return { dir, file };
    };
    const argvOf = (p, sources, report) => ['admit', p.phaseDir, '--phase', '58', '--graph', p.graphDir, '--sources', sources, '--pdf-review-report', report];

    test('run admit takes the report from --pdf-review-report', (t) => {
      const p = project(t);
      const sources = sourcesFile(t, { pdfReview: [item('P-1'), item('P-7')] });
      const { file } = reportFile(t, cleanReport());
      const sink = sinks({ readEpic: () => ({ owner: null }) });
      assert.equal(run(argvOf(p, sources, file), sink), 0);
      assert.deepEqual(sink.err, []);
      const result = JSON.parse(sink.out.join(''));
      assert.deepEqual(result.admitted.map((entry) => entry.key), ['pdf-review:P-1']);
      assert.deepEqual(keysAndReasons(result.human), [['pdf-review:P-7', 'pdf_review_unknown_id']]);
    });

    test('run admit refuses an unusable report file with exit 2 and writes nothing', (t) => {
      const p = project(t);
      const sources = sourcesFile(t, { pdfReview: [item('P-1')] });
      const big = reportFile(t, 'x'.repeat(4 * 1024 * 1024 + 1));
      const bad = reportFile(t, '{not json');
      const good = reportFile(t, cleanReport());
      const link = path.join(good.dir, 'link.json');
      fs.symlinkSync(good.file, link);
      const both = sourcesFile(t, { pdfReview: [item('P-1')], pdfReviewReport: cleanReport() });
      const cases = {
        'over 4 MiB': argvOf(p, sources, big.file),
        'a directory': argvOf(p, sources, good.dir),
        'a symbolic link': argvOf(p, sources, link),
        'invalid JSON': argvOf(p, sources, bad.file),
        'missing file': argvOf(p, sources, path.join(good.dir, 'none.json')),
        'named in both places': argvOf(p, both, good.file),
      };
      for (const [name, argv] of Object.entries(cases)) {
        const sink = sinks({ readEpic: () => assert.fail('the epic must not be read') });
        assert.equal(run(argv, sink), 2, name);
        assert.deepEqual(sink.out, [], name);
        assert.ok(sink.err.join('').trim().length > 0, name);
      }
      assert.deepEqual(fs.readdirSync(p.phaseDir).sort(), ['58-01-PLAN.md', '58-02-PLAN.md']);
    });
  });

  test('every pdf reason is produced by a case', () => {
    const produced = new Set();
    for (const [items, report] of [
      [[item('P-9')], cleanReport()],
      [[item('P-1')], { ...cleanReport(), sources: { expected: 3, reported: 2, degraded: [] } }],
      [[item('P-1')], null],
    ]) for (const entry of gather(items, report).human) produced.add(entry.reason);
    assert.deepEqual([...produced].sort(), [...PDF_REASONS].sort());
  });
});
