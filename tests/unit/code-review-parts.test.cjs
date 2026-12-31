'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../../plugins/delivery-pipeline/scripts/code-review-core.cjs');

const change = (file, additions = 1, deletions = 0, extra = {}) => ({ status: 'M', old_path: file, new_path: file,
  additions, deletions, paths: [file], ...extra });
const paths = groups => groups.map(group => group.paths);

test('every product path lands in exactly one part, in a deterministic order', () => {
  const changes = ['b/two.js', 'a/one.js', 'c/three.js', 'a/four.js', 'b/five.js'].map(file => change(file, 4));
  const groups = core.pathGroups(changes, 12);
  assert.deepEqual(paths(groups), paths(core.pathGroups([...changes].reverse(), 12)));
  assert.doesNotThrow(() => core.assertPathPartition(changes, groups));
  assert.deepEqual(groups.map(group => group.id), ['part-1', 'part-2', 'part-3']);
});

test('paths are packed in sorted order whatever the input order', () => {
  assert.deepEqual(paths(core.pathGroups([change('c/x.js', 4), change('b/x.js', 4), change('a/x.js', 4)], 10)), [['a/x.js', 'b/x.js'], ['c/x.js']]);
});

test('a directory stays whole while it fits; an oversized one splits and one huge file is its own part', () => {
  assert.deepEqual(paths(core.pathGroups([change('a/x.js', 4), change('a/y.js', 4), change('b/z.js', 4)], 10)),
    [['a/x.js', 'a/y.js'], ['b/z.js']]);
  assert.deepEqual(paths(core.pathGroups([change('a/x.js', 4), change('b/y.js', 4)], 10)), [['a/x.js', 'b/y.js']]);
  assert.deepEqual(paths(core.pathGroups([change('big/a.js', 5), change('big/huge.js', 90), change('big/z.js', 5)], 20)),
    [['big/a.js'], ['big/huge.js'], ['big/z.js']]);
});

test('a rename keeps both of its paths in one part and a binary change weighs one line', () => {
  const renamed = { status: 'R90', old_path: 'old/name.js', new_path: 'new/name.js', additions: 2, deletions: 2,
    paths: ['old/name.js', 'new/name.js'] };
  assert.ok(core.pathGroups([renamed, change('other/file.js', 40)], 10)
    .some(group => group.paths.includes('old/name.js') && group.paths.includes('new/name.js')));
  const binary = file => change(file, null, null, { binary: true });
  assert.deepEqual(paths(core.pathGroups([binary('a.png'), binary('b.png')], 2)), [['a.png', 'b.png']]);
  assert.deepEqual(paths(core.pathGroups([binary('a.png'), binary('b.png')], 1)), [['a.png'], ['b.png']]);
});

test('a part set that omits, repeats or invents a path is refused', () => {
  const changes = [change('a.js'), change('b.js')];
  assert.doesNotThrow(() => core.assertPathPartition(changes, [{ paths: ['a.js'] }, { paths: ['b.js'] }]));
  for (const parts of [[['a.js']], [['a.js'], ['a.js', 'b.js']], [['a.js', 'b.js', 'c.js']]])
    assert.throws(() => core.assertPathPartition(changes, parts.map(list => ({ paths: list }))), { code: 'INVALID_RESULT' });
});

const OPTIONS = { round: 1, scope: 'full', priorFindings: [], readSource: () => null };
const blocker = { id: 'F-1', severity: 'BLOCKER', path: 'a.js', line: 3, summary: 's', failure_scenario: 'f',
  fix_ticket: { title: 't', scope: 'x', files: ['a.js'] } };
const part = (review_completeness, limitations = [], findings = []) => ({ ordinal: 1, review_completeness, limitations, unresolved_sources: [],
  findings: findings.map((finding, index) => finding.severity === 'BLOCKER' ? { ...finding, ref: 'PB-1-' + (index + 1) } : finding) });
const final = (extra = {}) => ({ review_completeness: 'complete', limitations: [], unresolved_sources: [], findings: [], dispositions: [], ...extra });

test('coverage comes from the parts and a complete verdict needs every part reviewed', () => {
  const parts = [part('complete'), part('incomplete', ['unreadable']), part('complete', ['skipped'])];
  assert.deepEqual(core.normalizeFinal(final(), [], OPTIONS).coverage, []);
  assert.deepEqual(core.normalizeFinal(final({ review_completeness: 'incomplete', limitations: ['x'], coverage: [{ partition: 9, status: 'reviewed' }] }),
    parts, OPTIONS).coverage.map(entry => entry.status), ['reviewed', 'not-reviewed', 'not-reviewed']);
  assert.throws(() => core.normalizeFinal(final(), parts, OPTIONS), { code: 'INVALID_RESULT' });
});

test('a part BLOCKER needs a justified disposition from the final and an unresolved one keeps the verdict blocking', () => {
  const parts = [part('complete', [], [blocker])];
  const disposition = (value, justification = 'Verified in the handler.') => final({ dispositions: [{ ref: 'PB-1-1', disposition: value, justification }] });
  assert.equal(core.normalizeFinal(disposition('resolved'), parts, OPTIONS).verdict, 'pass');
  assert.equal(core.normalizeFinal(disposition('resolved'), parts, OPTIONS).dispositions.length, 0);
  assert.throws(() => core.normalizeFinal(final(), parts, OPTIONS), { code: 'JUDGMENT_OUTCOME_MISMATCH' });
  assert.throws(() => core.normalizeFinal(disposition('resolved', ''), parts, OPTIONS), { code: 'JUDGMENT_OUTCOME_MISMATCH' });
  assert.throws(() => core.normalizeFinal(disposition('maybe'), parts, OPTIONS), { code: 'JUDGMENT_OUTCOME_MISMATCH' });
  assert.throws(() => core.normalizeFinal(disposition('unresolved'), parts, OPTIONS), { code: 'JUDGMENT_OUTCOME_MISMATCH' });
  assert.equal(core.normalizeFinal(final({ ...disposition('unresolved'), findings: [blocker] }), parts, OPTIONS).verdict, 'needs-fix');
});

test('a part BLOCKER written as the CR alias still needs a disposition and an invalid severity refuses the part', () => {
  const group = { id: 'part-1', ordinal: 1, paths: ['a.js'] };
  const result = severity => ({ part: 'part-1', review_completeness: 'complete', limitations: [], unresolved_sources: [], summary: 'ok',
    findings: [{ ...blocker, severity }] });
  const normalized = core.normalizePart(result('CR'), group);
  assert.equal(normalized.findings[0].severity, 'BLOCKER');
  assert.equal(normalized.findings[0].ref, 'PB-1-1');
  assert.throws(() => core.normalizeFinal(final(), [normalized], OPTIONS), { code: 'JUDGMENT_OUTCOME_MISMATCH' });
  for (const bad of ['blocker', 'Blocker', 'HIGH', undefined])
    assert.throws(() => core.normalizePart(result(bad), group), { code: 'INVALID_RESULT' });
});

test('a part result must echo its part and keeps only bounded finding fields', () => {
  const group = { id: 'part-2', ordinal: 2, paths: ['a.js'] };
  const result = { part: 'part-2', review_completeness: 'complete', limitations: [], unresolved_sources: [], summary: 'No defects.',
    findings: [{ id: 'F-1', severity: 'BLOCKER', path: 'a.js', line: 3, summary: 's', model: 'forged', fix_ticket: { title: 't' } }] };
  assert.deepEqual(core.normalizePart(result, group).findings, [{ id: 'F-1', severity: 'BLOCKER', path: 'a.js', line: 3, summary: 's',
    ref: 'PB-2-1', fix_ticket: { title: 't' } }]);
  for (const changed of [{ part: 'part-1' }, { findings: 'none' }, { limitations: ['x'.repeat(2000)] }, { summary: '' }])
    assert.throws(() => core.normalizePart({ ...result, ...changed }, group), { code: 'INVALID_RESULT' });
});

test('dispositions that are not an array are a coded refusal, not a TypeError', () => {
  for (const dispositions of [{ ref: 'PB-1-1' }, 'resolved', 7, true])
    assert.throws(() => core.normalizeFinal(final({ dispositions }), [part('complete')], OPTIONS), { code: 'JUDGMENT_OUTCOME_MISMATCH' });
  assert.equal(core.normalizeFinal(final({ dispositions: undefined }), [], OPTIONS).verdict, 'pass');
});

test('a part result over its byte share is refused so the final always fits', () => {
  const group = { id: 'part-1', ordinal: 1, paths: ['a.js'] };
  const result = { part: 'part-1', review_completeness: 'complete', limitations: [], unresolved_sources: [], summary: 'ok',
    findings: Array.from({ length: 40 }, (_, index) => ({ id: 'F-' + index, severity: 'WARNING', path: 'a.js', line: 3, summary: 'x'.repeat(1000) })) };
  assert.throws(() => core.normalizePart(result, group), { code: 'INVALID_RESULT', partFormat: true,
    message: /^part result is \d+ UTF-8 bytes; the limit is 32768 bytes/ });
  assert.doesNotThrow(() => core.normalizePart({ ...result, findings: result.findings.slice(0, 10) }, group));
});

test('the runner checks the final at upper-bound size, then runs every part in order before the final', async () => {
  const groups = [1, 2, 3].map(ordinal => ({ id: 'part-' + ordinal, ordinal, paths: ['p' + ordinal] }));
  const changes = groups.map(group => change(group.paths[0]));
  const log = [];
  const result = await core.runParts(groups, { changes, check: parts => { log.push(['check', parts.length, parts[0].summary.length]); },
    part: async group => { log.push(['part', group.ordinal]); return { id: group.id, paths: group.paths }; },
    final: async parts => { log.push(['final', parts.map(entry => entry.id)]); return 'sealed'; } });
  assert.equal(result, 'sealed');
  assert.deepEqual(log, [['check', 3, 32768], ['part', 1], ['part', 2], ['part', 3], ['final', ['part-1', 'part-2', 'part-3']]]);
  const refused = [];
  await assert.rejects(core.runParts(groups, { changes, check() { throw Object.assign(new Error('too big'), { code: 'CONTEXT_OVER_BOUND' }); },
    part: group => refused.push(group), final: () => refused.push('final') }), { code: 'CONTEXT_OVER_BOUND' });
  assert.deepEqual(refused, []);
});

test('a part packet drops prior findings and carries only its own changes; the final carries the parts', () => {
  const base = { subject: 's', identity: { id: 's', repository: 'r', pr: 1, head: 'h', base_commit: 'b', merge_base: 'm', base_tree: 't', ticket_set_digest: 'd' },
    exactDiff: { base: 'm', head: 'h' }, integrationBase: {}, ticketSet: [], planAcceptance: [], round: { round: 1, scope: 'full' }, referenceDigest: 'x',
    priorFindings: [{ ref: 'P-01' }], changeMetadata: { changes: [change('a.js'), change('b.js')] } };
  const groups = core.pathGroups(base.changeMetadata.changes, 2);
  const forPart = core.assemblePacket({ ...base, part: groups[0], groups });
  assert.deepEqual(forPart.prior_findings, []);
  assert.deepEqual(forPart.change_metadata.changes.map(entry => entry.new_path), ['a.js']);
  assert.deepEqual(forPart.part, { id: 'part-1', ordinal: 1, of: 2, paths: ['a.js'] });
  const forFinal = core.assemblePacket({ ...base, parts: [{ id: 'part-1' }], groups });
  assert.equal(forFinal.prior_findings.length, 1);
  assert.equal(forFinal.change_metadata.changes.length, 2);
  assert.deepEqual(forFinal.parts, [{ id: 'part-1' }]);
  assert.equal(Object.hasOwn(core.assemblePacket(base), 'parts'), false);
});

test('the runner refuses parts that do not cover every changed path once, before the final', async () => {
  const groups = [{ id: 'part-1', ordinal: 1, paths: ['a.js'] }];
  const launched = [];
  await assert.rejects(core.runParts(groups, { changes: [change('a.js'), change('b.js')], check() {},
    part: async group => ({ id: group.id, paths: group.paths }), final: () => launched.push('final') }), { code: 'INVALID_RESULT' });
  assert.deepEqual(launched, []);
});

const PART_GROUP = { id: 'part-1', ordinal: 1, paths: ['a.js'] };
const partResult = summary => ({ part: 'part-1', review_completeness: 'complete', limitations: [], unresolved_sources: [], summary, findings: [] });
const refusal = message => ({ code: 'INVALID_RESULT', partFormat: true, message });

test('a part summary is bounded in UTF-8 bytes and a refusal names the field, its size and the limit', () => {
  const limit = core.PART_LIMITS.summaryBytes;
  assert.equal(limit, 2048);
  for (const summary of [undefined, null, 7, '', '   \n'])
    assert.throws(() => core.normalizePart(partResult(summary), PART_GROUP), refusal('part summary must be a non-empty string'));
  for (const summary of ['No defects.', 'x'.repeat(limit), 'ж'.repeat(limit / 2), '😀'.repeat(limit / 4), 'ж'.repeat(limit / 2 - 1) + 'xx'])
    assert.equal(core.normalizePart(partResult(summary), PART_GROUP).summary, summary);
  for (const [summary, bytes] of [['x'.repeat(limit + 1), limit + 1], ['ж'.repeat(limit / 2) + 'x', limit + 1],
    ['😀'.repeat(limit / 4) + 'x', limit + 1], ['ж'.repeat(3787) + 'x', 7575]])
    assert.throws(() => core.normalizePart(partResult(summary), PART_GROUP),
      refusal(`part summary is ${bytes} UTF-8 bytes; the limit is ${limit} bytes`));
});

test('the part schema admits only what the byte validator accepts, whatever the script', () => {
  const { summary, limitations, unresolved_sources: unresolved, findings } = core.PART_SCHEMA.properties;
  assert.deepEqual(summary, { type: 'string', maxLength: core.PART_LIMITS.summaryBytes / 4 });
  for (const list of [limitations, unresolved])
    assert.deepEqual(list, { type: 'array', maxItems: 128, items: { type: 'string', maxLength: core.PART_LIMITS.textBytes / 4 } });
  assert.equal(findings.maxItems, 128);
  for (const char of ['x', 'ж', '€', '😀']) {
    const atSchemaLimit = char.repeat(summary.maxLength), item = char.repeat(limitations.items.maxLength);
    assert.equal([...atSchemaLimit].length, summary.maxLength);
    assert.doesNotThrow(() => core.normalizePart({ ...partResult(atSchemaLimit), review_completeness: 'incomplete',
      limitations: [item], unresolved_sources: [item] }, PART_GROUP));
  }
});

test('part lists refuse with the entry, its size and the limit', () => {
  assert.throws(() => core.normalizePart({ ...partResult('ok'), limitations: ['fine', 'ж'.repeat(513)] }, PART_GROUP),
    refusal('part limitations[1] is 1026 UTF-8 bytes; the limit is 1024 bytes'));
  assert.throws(() => core.normalizePart({ ...partResult('ok'), unresolved_sources: [''] }, PART_GROUP),
    refusal('part unresolved_sources[0] must be a non-empty string'));
  assert.throws(() => core.normalizePart({ ...partResult('ok'), limitations: Array(129).fill('x') }, PART_GROUP),
    refusal('part limitations has 129 entries; the limit is 128'));
  assert.throws(() => core.normalizePart({ ...partResult('ok'), findings: Array(129).fill({}) }, PART_GROUP),
    refusal('part findings has 129 entries; the limit is 128'));
});

test('every part prompt states the summary, list and size bounds from the shared limits', () => {
  const [text] = core.partDirections({ part: { ordinal: 1, of: 2 } });
  assert.match(text, /summary is a short synopsis of at most 2048 UTF-8 bytes \(512 characters always fit\)/);
  assert.match(text, /put evidence and detail in findings, never in summary/);
  assert.match(text, /at most 128 non-empty strings of at most 1024 UTF-8 bytes each; findings holds at most 128 entries/);
  assert.match(text, /of at most 32768 UTF-8 bytes/);
  assert.doesNotMatch(text, /refused your previous answer/);
  const [retry] = core.partDirections({ part: { ordinal: 1, of: 2 }, refusal: 'part summary is 7573 UTF-8 bytes; the limit is 2048 bytes' });
  assert.ok(retry.startsWith(text));
  assert.match(retry, /The host refused your previous answer for this part: part summary is 7573 UTF-8 bytes; the limit is 2048 bytes\./);
});

test('a part-format refusal relaunches that part once with the refusal; other refusals and the final never retry', async () => {
  const groups = [1, 2].map(ordinal => ({ id: 'part-' + ordinal, ordinal, paths: ['p' + ordinal] }));
  const changes = groups.map(group => change(group.paths[0]));
  const formatError = () => { try { core.normalizePart(partResult('ж'.repeat(3000)), PART_GROUP); } catch (error) { return error; } };
  const run = async (behaviour) => {
    const log = [];
    const outcome = await core.runParts(groups, { changes, check() {},
      part: async (group, hint) => { log.push([group.ordinal, hint ?? null]); return behaviour(group, hint, log); },
      final: async parts => { log.push(['final', parts.map(entry => entry.id)]); return 'sealed'; } }).catch(error => error);
    return { log, outcome };
  };
  const recovered = await run((group, hint) => { if (group.ordinal === 2 && !hint) throw formatError(); return { id: group.id, paths: group.paths }; });
  assert.equal(recovered.outcome, 'sealed');
  assert.deepEqual(recovered.log, [[1, null], [2, null], [2, 'part summary is 6000 UTF-8 bytes; the limit is 2048 bytes'], ['final', ['part-1', 'part-2']]]);
  const twice = await run(() => { throw formatError(); });
  assert.equal(twice.outcome.message, 'part summary is 6000 UTF-8 bytes; the limit is 2048 bytes (after one format retry)');
  assert.equal(twice.log.length, 2, 'one retry, then the refusal stands and no final runs');
  const custody = await run(() => { throw Object.assign(new Error('receipt missing'), { code: 'MISSING_RECEIPT' }); });
  assert.equal(custody.outcome.code, 'MISSING_RECEIPT');
  assert.deepEqual(custody.log, [[1, null]]);
  const plainInvalid = await run(() => { throw Object.assign(new Error('not a part refusal'), { code: 'INVALID_RESULT' }); });
  assert.deepEqual(plainInvalid.log, [[1, null]]);
  const finalLog = [];
  await assert.rejects(core.runParts(groups, { changes, check() {}, part: async group => ({ id: group.id, paths: group.paths }),
    final: async () => { finalLog.push('final'); throw formatError(); } }), refusal(/part summary is 6000/));
  assert.deepEqual(finalLog, ['final']);
});

test('the final reviewer is told the justification and whole-result bounds the hosts enforce, and an oversized justification names its size', () => {
  const scripts = '../../plugins/delivery-pipeline/scripts/';
  assert.equal(require(scripts + 'claude-role-host.cjs').RESULT_MAX_BYTES, core.RESULT_MAX_BYTES);
  assert.equal(require(scripts + 'codex-arch-review-context.cjs').RESULT_MAX_BYTES, core.RESULT_MAX_BYTES);
  assert.equal(core.RESULT_BOUND, 'Return the whole JSON object, evidence_markdown included, within 131072 UTF-8 bytes (128 KiB).');
  for (const integrator of [true, false])
    assert.match(core.partDirections({ parts: [], integrator })[0], /justification\}, with justification non-empty text of at most 1024 UTF-8 bytes/);
  const parts = [{ ...part('complete'), findings: [{ id: 'F-1', severity: 'BLOCKER', ref: 'PB-1-1' }] }];
  const settle = justification => core.settleParts({ dispositions: [{ ref: 'PB-1-1', disposition: 'disputed', justification }] }, parts, false);
  assert.equal(settle('ж'.repeat(512)).own.length, 1);
  assert.throws(() => settle('ж'.repeat(513)),
    { code: 'JUDGMENT_OUTCOME_MISMATCH', message: 'disposition PB-1-1 justification is 1026 UTF-8 bytes; the limit is 1024 bytes' });
  assert.throws(() => settle(''), { code: 'JUDGMENT_OUTCOME_MISMATCH', message: /needs one justified disposition/ });
});

const ROLE_BOUNDARY = 'Static review only; runtime tests were not executed and separate native acceptance was not checked.';

test('limitations mean obstacles to the assigned scope: a complete part with any list entry is a counted part-format refusal', () => {
  const statedScope = { ...partResult('Reviewed every assigned path. ' + ROLE_BOUNDARY) };
  assert.equal(core.normalizePart(statedScope, PART_GROUP).review_completeness, 'complete', 'role boundaries belong in summary');
  for (const [lists, counts] of [[{ limitations: [ROLE_BOUNDARY] }, [1, 0]], [{ unresolved_sources: ['src/a.js', 'src/b.js'] }, [0, 2]],
    [{ limitations: ['x', 'y'], unresolved_sources: ['z'] }, [2, 1]]]) {
    const error = (() => { try { core.normalizePart({ ...statedScope, ...lists }, PART_GROUP); } catch (caught) { return caught; } })();
    assert.equal(error?.partFormat, true);
    assert.equal(error.message, `part review_completeness is complete but limitations has ${counts[0]} entries and unresolved_sources `
      + `has ${counts[1]}; complete requires both lists empty`);
    assert.doesNotMatch(error.message, /Static review|src[/]/, 'the refusal carries counts, never the model text');
  }
  const unread = core.normalizePart({ ...statedScope, review_completeness: 'incomplete', limitations: ['src/c.js was not read'],
    unresolved_sources: ['src/c.js'] }, PART_GROUP);
  assert.equal(unread.review_completeness, 'incomplete', 'a real gap stays an incomplete part');
});

test('a complete verdict over a part that is not reviewed names each part and its reasons', () => {
  const settled = [{ ...part('complete'), id: 'part-1' }, { ...part('incomplete', ['src/b.js was not read']), id: 'part-2' },
    { ...part('incomplete'), id: 'part-3', unresolved_sources: ['src/c.js'] }];
  assert.throws(() => core.settleParts({}, settled, true), { code: 'INVALID_RESULT',
    message: 'complete review has unreviewed parts: part-2 (incomplete, limitations 1); part-3 (incomplete, unresolved_sources 1)' });
  assert.deepEqual(core.settleParts({}, settled, false).coverage.map(entry => entry.status), ['reviewed', 'not-reviewed', 'not-reviewed']);
  assert.throws(() => core.normalizeFinal(final(), settled, OPTIONS), { message: /^complete review has unreviewed parts: part-2/ });
});

test('every review prompt that asks for completeness carries the one shared definition of limitations', () => {
  const rule = core.COMPLETENESS_RULE;
  assert.match(rule, /limitations lists only obstacles that kept you from verifying your assigned scope/);
  assert.match(rule, /tests or CI were not run, that runtime, deployed or separate acceptance was not checked/);
  assert.equal(require('../../plugins/delivery-pipeline/scripts/codex-arch-review-context.cjs').COMPLETENESS_RULE, rule);
  assert.ok(core.partDirections({ part: { ordinal: 1, of: 2 } })[0].includes(rule));
  assert.ok(core.partDirections({ parts: [] })[0].includes(rule), 'the code-review final owns its own completeness');
  for (const integrator of [true, false])
    assert.match(core.partDirections({ parts: [], integrator })[0], /A part counts as reviewed only when its review_completeness is complete with empty limitations and unresolved_sources/);
  assert.match(core.partDirections({ part: { ordinal: 1, of: 2 }, refusal: 'x' })[0], /within every bound and rule above/);
});

test('a part BLOCKER keeps a valid fix decision and drops a malformed one without losing its severity or ref', () => {
  const group = { id: 'part-1', ordinal: 1, paths: ['a.js'] };
  const decision = { touches: [{ adr: 'ADR-040', label: 'R-12' }], changes: 'changed' };
  const result = fix_ticket => ({ part: 'part-1', review_completeness: 'complete', limitations: [], unresolved_sources: [], summary: 'ok',
    findings: [{ ...blocker, fix_ticket }] });
  const kept = core.normalizePart(result({ ...blocker.fix_ticket, decision }), group).findings[0];
  assert.deepEqual(kept.fix_ticket, { ...blocker.fix_ticket, decision });
  assert.equal(kept.severity, 'BLOCKER');
  assert.equal(kept.ref, 'PB-1-1');
  for (const bad of [{ ...decision, changes: 'maybe' }, { ...decision, extra: true }, 'none', null, { touches: [], changes: 'none', x: 1 }]) {
    const dropped = core.normalizePart(result({ ...blocker.fix_ticket, decision: bad }), group).findings[0];
    assert.equal(dropped.severity, 'BLOCKER');
    assert.equal(dropped.ref, 'PB-1-1');
    assert.deepEqual(dropped.fix_ticket, blocker.fix_ticket);
    assert.equal(Object.hasOwn(dropped.fix_ticket, 'decision'), false);
  }
  const input = { ...blocker.fix_ticket, decision: { touches: [{ adr: 'ADR-040', label: 'R-12' }], changes: 'none' } };
  const copied = core.normalizePart(result(input), group).findings[0];
  input.decision.touches[0].label = 'R-99';
  assert.equal(copied.fix_ticket.decision.touches[0].label, 'R-12');
});

test('the final review seals a valid decision on its own BLOCKER and an unresolved part BLOCKER still blocks', () => {
  const decision = { touches: [{ adr: 'ADR-040', label: 'R-12' }], changes: 'none' };
  const parts = [part('complete', [], [blocker])];
  const dispositions = [{ ref: 'PB-1-1', disposition: 'unresolved', justification: 'Verified in the handler.' }];
  const sealed = core.normalizeFinal(final({ dispositions, findings: [{ ...blocker, fix_ticket: { ...blocker.fix_ticket, decision } }] }), parts, OPTIONS);
  assert.equal(sealed.verdict, 'needs-fix');
  assert.deepEqual(sealed.findings[0].fix_ticket.decision, decision);
  const malformed = core.normalizeFinal(final({ dispositions,
    findings: [{ ...blocker, fix_ticket: { ...blocker.fix_ticket, decision: { touches: [], changes: 'maybe' } } }] }), parts, OPTIONS);
  assert.equal(malformed.verdict, 'needs-fix');
  assert.equal(malformed.findings[0].severity, 'BLOCKER');
  assert.equal(Object.hasOwn(malformed.findings[0].fix_ticket, 'decision'), false);
});

test('a part-based final still needs every verdict and a part answer carries none', () => {
  const criterion = index => ({ ticket: 'T-1', index, path: '.planning/phases/1-gate/01-01-PLAN.md', line: index, occurrence: 1,
    occurrences: 1, line_text: '- criterion ' + index, text: '- criterion ' + index, files: ['a.js'] });
  const options = { ...OPTIONS, criteria: [criterion(1), criterion(2)] };
  const entries = [1, 2].map(index => ({ ticket: 'T-1', index, verdict: 'met', evidence: 'seen' }));
  const parts = [part('complete')];
  const short = core.normalizeFinal(final({ criteria: entries.slice(0, 1) }), parts, options);
  assert.equal(short.verdict, 'incomplete');
  assert.deepEqual(short.criteria_gaps.missing.map(gap => gap.index), [2]);
  assert.equal(core.normalizeFinal(final({ criteria: entries }), parts, options).verdict, 'pass');
  const answered = core.normalizePart({ part: 'part-1', review_completeness: 'complete', limitations: [], unresolved_sources: [],
    summary: 'ok', findings: [], criteria: entries }, { id: 'part-1', ordinal: 1, paths: ['a.js'] });
  assert.equal(Object.hasOwn(answered, 'criteria'), false);
});

test('only a gated final is told to judge criteria, over the whole epic and within both bounds; a part is told nothing', () => {
  const { criterionDirections } = require('../../plugins/delivery-pipeline/scripts/claude-role-host.cjs');
  const focused = { merge_base: 'a'.repeat(40), head: 'b'.repeat(40) };
  for (const context of [undefined, { focused }, { focused, criterion_gate: false }])
    assert.deepEqual(criterionDirections(context), []);
  const text = criterionDirections({ focused, criterion_gate: true }).join(' ');
  for (const stated of [`git diff ${focused.merge_base}...${focused.head}`, '--name-status', 'role_context.change_metadata.changes',
    'report findings from that delta as before', 'one entry {ticket, index, verdict, evidence, fix_ticket} is owed per listed criterion',
    `for at most the first ${core.CRITERIA_MAX} in listed order`, 'met, not met or not verifiable',
    `at most ${core.CRITERION_EVIDENCE_BYTES} UTF-8 bytes each and the host cuts longer text`,
    'another property, another verdict word or a repeated key', 'counts as unanswered',
    'Leave a fix_ticket out when space is short, never a verdict', 'No criterion makes the review incomplete'])
    assert.ok(text.includes(stated), stated);
  assert.doesNotMatch(core.partDirections({ part: { ordinal: 1, of: 2 } })[0], /criteri/i);
});
