'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { planAcceptanceCriteriaLines } = require('./frontmatter.cjs');
const CONTRACT_ID = 'shipyard.phase-code-review.v1';
const ROUND_CAP = 3;
const ROUND_CEILING = 5;
const LINEAGE_BOUND = 32;
const PORTION_BOUND = 24;
const FINAL_BOUND = 8;
// @contract: the most acceptance criteria one final phase review supports.
const CRITERIA_MAX = 400;
// @contract: the evidence of one criterion verdict is cut to this many UTF-8 bytes.
const CRITERION_EVIDENCE_BYTES = 160;
const CRITERION_VERDICTS = Object.freeze(['met', 'not met', 'not verifiable']);
const CRITERION_KEYS = Object.freeze(['ticket', 'index', 'verdict', 'evidence', 'fix_ticket']);
const INCOMPLETE_BOUND = 2;
const PART_BUDGET = Object.freeze({ claude: 40000, codex: 10000 });
const PART_MAX_BYTES = 32 * 1024;
const PART_LIMITS = Object.freeze({ summaryBytes: 2048, textBytes: 1024, items: 128 });
const RESULT_MAX_BYTES = 128 * 1024;
const RESULT_BOUND = `Return the whole JSON object, evidence_markdown included, within ${RESULT_MAX_BYTES} UTF-8 bytes (128 KiB).`;
// @contract: maxLength counts code points of up to 4 UTF-8 bytes, so a schema-valid part passes the byte checks.
const codePoints = bytes => Math.floor(bytes / 4);
const PART_SCHEMA = Object.freeze({ type: 'object', required: ['part', 'review_completeness', 'limitations', 'unresolved_sources', 'summary', 'findings'],
  properties: { part: { type: 'string' }, review_completeness: { enum: ['complete', 'incomplete'] },
    summary: { type: 'string', maxLength: codePoints(PART_LIMITS.summaryBytes) },
    limitations: { type: 'array', maxItems: PART_LIMITS.items, items: { type: 'string', maxLength: codePoints(PART_LIMITS.textBytes) } },
    unresolved_sources: { type: 'array', maxItems: PART_LIMITS.items, items: { type: 'string', maxLength: codePoints(PART_LIMITS.textBytes) } },
    findings: { type: 'array', maxItems: PART_LIMITS.items, items: { type: 'object' } } } });
const PART_BOUNDS = `summary is a short synopsis of at most ${PART_LIMITS.summaryBytes} UTF-8 bytes (${codePoints(PART_LIMITS.summaryBytes)} characters always fit); `
  + `put evidence and detail in findings, never in summary. limitations and unresolved_sources hold at most ${PART_LIMITS.items} non-empty strings `
  + `of at most ${PART_LIMITS.textBytes} UTF-8 bytes each; findings holds at most ${PART_LIMITS.items} entries.`;
// @contract: limitations name only obstacles to the assigned scope; complete requires both lists empty.
const COMPLETENESS_RULE = 'limitations lists only obstacles that kept you from verifying your assigned scope, such as an unread path, '
  + 'diff slice or source. Boundaries of this read-only role are not limitations: say in summary that the review was static, that tests '
  + 'or CI were not run, that runtime, deployed or separate acceptance was not checked, or that paths outside your scope were not '
  + 'reviewed. review_completeness complete requires empty limitations and unresolved_sources; otherwise return incomplete.';
const SOURCE_MAX_BYTES = 2 * 1024 * 1024;
const SEVERITIES = Object.freeze(['BLOCKER', 'WARNING', 'INFO']);
const VERDICTS = Object.freeze(['pass', 'needs-fix', 'incomplete']);
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const bounded = (value, max = 1024) => typeof value === 'string' && value.trim() !== '' && Buffer.byteLength(value) <= max;
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function textRefusal(value, label, max) {
  if (typeof value !== 'string' || value.trim() === '') return `${label} must be a non-empty string`;
  const bytes = Buffer.byteLength(value);
  return bytes > max ? `${label} is ${bytes} UTF-8 bytes; the limit is ${max} bytes` : null;
}
function cutBytes(text, maxBytes) {
  let cut = '';
  let size = 0;
  for (const point of text) {
    size += Buffer.byteLength(point);
    if (size > maxBytes) break;
    cut += point;
  }
  return cut;
}
// @security: reviewer text leaves here as one line without markup or plan syntax, bounded in UTF-8 bytes.
function oneLine(text, maxBytes) {
  const flat = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/[`<>[\]*"\\#]/g, '')
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '').replace(/\s+/g, ' ').trim();
  return cutBytes(flat, maxBytes).replace(/[\s_]+$/, '');
}
function requireText(value, label, max = 1024) {
  const refusal = textRefusal(value, label, max);
  if (refusal) fail('INVALID_RESULT', refusal);
  return value;
}
// @contract: a part-format refusal names the field, its size and the limit; only these refusals may be retried.
function partFormat(message) { throw Object.assign(new Error(message), { code: 'INVALID_RESULT', partFormat: true }); }
function validateReviewExtension(value, slot) {
  const none = value === null || value === undefined;
  if (slot === null) {
    if (none) return;
    fail('INVALID_RESULT', 'invalid review extension');
  }
  if (none) {
    if (slot > ROUND_CAP) fail('INVALID_RESULT', 'invalid review extension');
    return;
  }
  const field = (key, max) => typeof value[key] === 'string' && bounded(value[key], max) && !/[\x00-\x1f\x7f]/.test(value[key]);
  if (slot <= ROUND_CAP || !object(value) || Object.keys(value).sort().join() !== 'at,operator,reason'
      || !field('operator', 128) || !field('reason', 200) || !field('at', 24)
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.at) || !Number.isFinite(Date.parse(value.at)) || new Date(value.at).toISOString() !== value.at)
    fail('INVALID_RESULT', 'invalid review extension');
}
function contractDigest(referenceDigest) { return hash(CONTRACT_ID + '\n' + referenceDigest); }
function normalizeSourceLine(text) { return text.normalize('NFC').replace(/\s+/gu, ' ').trim(); }
function normalizeCitedPath(value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 1024
      || /[\\\x00-\x1f\x7f]/.test(value) || path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)
      || value.split('/').includes('..')) return null;
  const normalized = path.posix.normalize(value.replace(/^[.][/]/, ''));
  return normalized === '.' ? null : normalized;
}
function lineIdentity({ path: file, lineText, ordinal }) {
  const normalized = normalizeCitedPath(file);
  if (!normalized || typeof lineText !== 'string' || !normalizeSourceLine(lineText) || !positive(ordinal))
    fail('INVALID_RESULT', 'a source identity requires a path, non-empty source line and positive ordinal');
  return hash([normalized, normalizeSourceLine(lineText), String(ordinal)].join('\n'));
}
function sourceRows(source) {
  const lines = source.split('\n'), counts = new Map();
  if (source.endsWith('\n')) lines.pop();
  const rows = lines.map(raw => {
    const text = normalizeSourceLine(raw), rank = (counts.get(text) || 0) + 1;
    counts.set(text, rank);
    return { text, rank };
  });
  return { rows, counts };
}
const sourceIndexes = new WeakMap();
function indexSource(readSource, file, source) {
  const byFile = sourceIndexes.get(readSource) || sourceIndexes.set(readSource, new Map()).get(readSource);
  let index = byFile.get(file);
  if (index?.source !== source) {
    if (Buffer.byteLength(source) > SOURCE_MAX_BYTES || source.includes('\0')) return null;
    byFile.set(file, index = { source, ...sourceRows(source) });
  }
  return index;
}
function resolveCitation({ path: file, line, quotedText, readSource }) {
  const missing = { citation: 'missing', identity: null, line_text: null, occurrence: null, occurrences: null };
  const normalized = normalizeCitedPath(file);
  if (!normalized || !positive(line) || typeof readSource !== 'function') return missing;
  let source;
  try { source = readSource(normalized); } catch { return missing; }
  if (Buffer.isBuffer(source)) source = source.toString('utf8');
  const index = typeof source === 'string' && indexSource(readSource, normalized, source);
  if (!index || line > index.rows.length) return missing;
  const { text, rank } = index.rows[line - 1];
  if (!text || Buffer.byteLength(text) > 1024) return missing;
  if (typeof quotedText === 'string' && quotedText.length > 0 && normalizeSourceLine(quotedText) !== text)
    return { ...missing, citation: 'unmatched' };
  return { citation: 'resolved', line_text: text, occurrence: rank, occurrences: index.counts.get(text),
    identity: lineIdentity({ path: normalized, lineText: text, ordinal: rank }) };
}
function createSourceReader({ git, head }) {
  const cache = new Map();
  return file => {
    const normalized = normalizeCitedPath(file);
    if (!normalized) return null;
    if (cache.has(normalized)) return cache.get(normalized);
    let text = null;
    try {
      const listing = git(['ls-tree', '-z', head, '--', normalized], 8192);
      const entries = String(listing).split('\0').filter(Boolean);
      const entry = entries.length === 1 && /^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(entries[0]);
      if (entry && entry[3] === normalized) {
        const content = git(['cat-file', 'blob', entry[2]], SOURCE_MAX_BYTES);
        if (typeof content === 'string' && Buffer.byteLength(content) <= SOURCE_MAX_BYTES && !content.includes('\0')) text = content;
      }
    } catch {}
    cache.set(normalized, text);
    return text;
  };
}
function completeFixTicket(value) {
  return object(value) && bounded(value.title) && bounded(value.scope)
    && Array.isArray(value.files) && value.files.length > 0 && value.files.length <= 128 && value.files.every(file => bounded(file))
    && (value.depends_on === undefined || (Array.isArray(value.depends_on) && value.depends_on.length <= 128
      && value.depends_on.every(id => bounded(id) && !/\s/.test(id))));
}
const FIX_DECISION_CHANGES = Object.freeze(['none', 'changed', 'unsure']);
const FIX_DECISION_TOUCHES = 16;
const hasExactKeys = (value, keys) => { const own = Object.keys(value); return own.length === keys.length && keys.every(key => own.includes(key)); };
// @contract: a valid decision is a fresh copy; anything else is null, which readers treat as unsure.
function fixDecision(value) {
  if (!object(value) || !hasExactKeys(value, ['touches', 'changes'])) return null;
  const { touches, changes } = value;
  if (!FIX_DECISION_CHANGES.includes(changes) || !Array.isArray(touches) || touches.length > FIX_DECISION_TOUCHES) return null;
  const copied = [];
  for (const touch of touches) {
    if (!object(touch) || !hasExactKeys(touch, ['adr', 'label'])) return null;
    const { adr, label } = touch;
    if (typeof adr !== 'string' || !/^ADR-[0-9]+$/.test(adr) || typeof label !== 'string' || !/^[A-Z][A-Z0-9]*-[0-9]+$/.test(label)) return null;
    copied.push({ adr, label });
  }
  return { touches: copied, changes };
}
function sealedFixTicket(fixTicket) {
  const { decision, ...rest } = fixTicket;
  const valid = fixDecision(decision);
  return valid ? { ...rest, decision: valid } : rest;
}
function boundedList(value, label) {
  if (!Array.isArray(value) || value.length > 128 || value.some(text => !bounded(text)))
    fail('INVALID_RESULT', `${label} must have at most 128 strings of at most 1024 bytes`);
  return value;
}
// @contract: an anchor takes its line text and rank from the same rule a citation of that line uses.
function criterionAnchors(planContent) {
  const source = String(planContent), { rows, counts } = sourceRows(source);
  return planAcceptanceCriteriaLines(source).map(({ line }) => {
    const { text, rank } = rows[line - 1];
    return { line, occurrence: rank, occurrences: counts.get(text), line_text: cutBytes(text, 1024).trimEnd() };
  });
}
// @contract: every input comes from the role context, so replay computes the same list.
function expectedCriteria(roleContext) {
  if (roleContext?.criterion_gate !== true) return null;
  const { plan_acceptance: plans, ticket_set: ticketSet } = roleContext;
  if (!Array.isArray(plans) || !Array.isArray(ticketSet))
    fail('MISSING_JUDGMENT_CONTEXT', 'the criterion gate requires plan_acceptance and ticket_set');
  const merged = new Map(ticketSet.filter(entry => entry?.evidence?.status === 'merged').map(entry => [entry.id, entry]));
  return plans.flatMap(plan => {
    const ticket = merged.get(plan.id);
    if (!ticket) return [];
    const { id, path: file, acceptance, criteria_at: anchors } = plan;
    if (!Array.isArray(acceptance) || !Array.isArray(anchors) || anchors.length !== acceptance.length)
      fail('MISSING_JUDGMENT_CONTEXT', `the criterion gate requires one criteria_at anchor per criterion of ${id}`);
    return anchors.map(({ line, occurrence, occurrences, line_text }, position) => ({ ticket: id, index: position + 1, path: file,
      line, occurrence, occurrences, line_text, text: acceptance[position], files: ticket.row?.files ?? [] }));
  });
}
function criterionOptions(roleContext) {
  const criteria = expectedCriteria(roleContext);
  return criteria ? { criteria, criteriaReportOnly: roleContext.code_review_mode === 'report' } : {};
}
const criterionKey = ({ ticket, index }) => JSON.stringify([ticket, index]);
// @security: model entries only fill host keys; a malformed or repeated entry is dropped and never refuses.
function judgeCriteria(answered, expected) {
  const entries = Array.isArray(answered) ? answered : [];
  const named = new Map();
  for (const entry of entries) {
    if (!object(entry) || typeof entry.ticket !== 'string' || !positive(entry.index)) continue;
    named.set(criterionKey(entry), named.has(criterionKey(entry)) ? null : entry);
  }
  const verdicts = [], missing = [];
  for (const criterion of expected.slice(0, CRITERIA_MAX)) {
    const entry = named.get(criterionKey(criterion));
    const usable = entry && Object.keys(entry).every(key => CRITERION_KEYS.includes(key))
      && CRITERION_VERDICTS.includes(entry.verdict) && typeof entry.evidence === 'string';
    const evidence = usable ? cutBytes(entry.evidence, CRITERION_EVIDENCE_BYTES) : '';
    if (evidence.trim()) verdicts.push({ criterion, verdict: entry.verdict, evidence, fixTicket: entry.fix_ticket });
    else missing.push(criterion);
  }
  return { listed: expected.length, verdicts, missing, above: expected.length > CRITERIA_MAX,
    dropped: entries.length > verdicts.length };
}
function criterionLimitations({ listed, missing, above }) {
  const keys = missing.slice(0, 8).map(({ ticket, index }) => `${ticket}#${index}`).join(', ');
  return [
    ...(missing.length ? [`listed acceptance criteria without a verdict: ${missing.length} (${keys}${missing.length > 8 ? ', ...' : ''})`] : []),
    ...(above ? [`${listed} acceptance criteria are listed; only the first ${CRITERIA_MAX} can be judged`] : []),
  ].map(text => cutBytes(text, 1024));
}
const sealable = text => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
function sealableFixTicket(value) {
  return completeFixTicket(value) && [value.title, value.scope, ...value.files, ...(value.depends_on ?? [])].every(sealable);
}
function criterionFixTicket({ ticket, index, files }, plan, wanted, seen) {
  const exact = files.filter(file => bounded(file) && sealable(file) && !/[*?[{]|\/$/.test(file)).slice(0, 64);
  return { title: wanted || 'Meet an unmet acceptance criterion',
    scope: cutBytes(`Meet acceptance criterion ${index} of ticket ${ticket}, judged not met by the final review. `
      + `Criterion: ${wanted} Evidence: ${seen}`, 1024),
    files: exact.length ? exact : [plan], decision: { touches: [], changes: 'none' } };
}
// @security: only the host sets the criterion field of a finding.
function criterionFinding({ criterion, evidence, fixTicket }) {
  const { ticket, index, line, occurrence, occurrences, line_text, text } = criterion;
  const file = normalizeCitedPath(criterion.path);
  const wanted = oneLine(text, 200), seen = oneLine(evidence, CRITERION_EVIDENCE_BYTES);
  const label = `acceptance criterion ${index} of ${ticket}`;
  return { id: `criterion-${ticket}-${index}`, rule: 'criterion-not-met', severity: 'BLOCKER', criterion: { ticket, index },
    path: file, line, summary: cutBytes(`Not met: ${label}. ${wanted}`, 1024),
    failure_scenario: cutBytes(`The reviewed head does not meet ${label}. ${seen}`, 1024),
    fix_ticket: sealableFixTicket(fixTicket) ? sealedFixTicket(fixTicket) : criterionFixTicket(criterion, file, wanted, seen),
    citation: 'resolved', line_text, occurrence, occurrences,
    identity: lineIdentity({ path: file, lineText: line_text, ordinal: occurrence }), classification: 'new', blocking: true };
}
// @invariant: unmet criteria displace only warnings within the finding bound, and one blocking finding always stays.
function fitFindings(unmet, findings) {
  if (!unmet.length || unmet.length + findings.length <= 128) return [...unmet, ...findings];
  const droppable = finding => finding.severity === 'WARNING' && !finding.suppressed;
  const fixed = findings.filter(finding => !droppable(finding)).length;
  const hosted = unmet.slice(0, Math.max(findings.some(finding => finding.blocking) ? 0 : 1, 128 - fixed));
  let room = 128 - fixed - hosted.length;
  return [...hosted, ...findings.filter(finding => !droppable(finding) || room-- > 0)];
}
function changePath(change) { return change.new_path ?? change.old_path; }
const PORTION_OWED_PERCENT = 75;
function changeWeight(change) { return 1 + (change.additions ?? 0) + (change.deletions ?? 0); }
function portionOwed({ changes, budget, outstanding = false }) {
  const total = changes.reduce((sum, change) => sum + changeWeight(change), 0);
  const threshold = Math.ceil(budget * PORTION_OWED_PERCENT / 100);
  const reason = outstanding ? 'outstanding' : changes.length === 0 ? 'no-delta' : total < threshold ? 'below-threshold' : 'owed';
  return { owed: reason === 'owed', reason, weight: total, threshold };
}
function pathGroups(changes, budget) {
  const directories = new Map();
  for (const change of [...changes].sort((a, b) => changePath(a) < changePath(b) ? -1 : changePath(a) > changePath(b) ? 1 : 0)) {
    const directory = path.posix.dirname(changePath(change));
    directories.set(directory, [...(directories.get(directory) || []), change]);
  }
  const groups = [];
  let open = null;
  const place = items => {
    const size = items.reduce((sum, change) => sum + changeWeight(change), 0);
    if (open && open.size + size <= budget) { open.changes.push(...items); open.size += size; }
    else groups.push(open = { changes: [...items], size });
  };
  for (const items of directories.values()) {
    if (items.reduce((sum, change) => sum + changeWeight(change), 0) <= budget) place(items);
    else for (const change of items) place([change]);
  }
  return groups.map((group, index) => ({ id: 'part-' + (index + 1), ordinal: index + 1, changes: group.changes,
    paths: [...new Set(group.changes.flatMap(change => change.paths))].sort() }));
}
function assertPathPartition(changes, parts) {
  const expected = changes.flatMap(change => change.paths).sort(), actual = parts.flatMap(part => part.paths).sort();
  if (expected.length !== actual.length || expected.some((value, index) => value !== actual[index]))
    fail('INVALID_RESULT', 'parts must cover every product path exactly once');
}
function findingSeverity(finding) {
  const severity = ({ CR: 'BLOCKER', WR: 'WARNING', IN: 'INFO' })[finding.severity] || finding.severity;
  if (!SEVERITIES.includes(severity)) fail('INVALID_RESULT', 'invalid finding severity');
  return severity;
}
function partList(value, label) {
  if (!Array.isArray(value)) partFormat(`part ${label} must be an array of strings`);
  if (value.length > PART_LIMITS.items) partFormat(`part ${label} has ${value.length} entries; the limit is ${PART_LIMITS.items}`);
  value.forEach((text, index) => { const refusal = textRefusal(text, `part ${label}[${index}]`, PART_LIMITS.textBytes); if (refusal) partFormat(refusal); });
  return value;
}
function normalizePart(result, group, integrator = false) {
  try { return normalizePartResult(result, group, integrator); }
  catch (error) { if (error?.code === 'INVALID_RESULT') error.partFormat = true; throw error; }
}
function normalizePartResult(result, group, integrator) {
  if (!object(result) || result.part !== group.id || !['complete', 'incomplete'].includes(result.review_completeness))
    partFormat(`part result must echo part ${group.id} with review_completeness complete or incomplete`);
  if (!Array.isArray(result.findings)) partFormat('part findings must be an array');
  if (result.findings.length > PART_LIMITS.items) partFormat(`part findings has ${result.findings.length} entries; the limit is ${PART_LIMITS.items}`);
  const summaryRefusal = textRefusal(result.summary, 'part summary', PART_LIMITS.summaryBytes);
  if (summaryRefusal) partFormat(summaryRefusal);
  const findings = result.findings.map((finding, index) => {
    if (!object(finding)) fail('INVALID_RESULT', 'part finding must be an object');
    const { id, path: file, line, line_text, summary, failure_scenario, rule, fix_ticket, type, evidence, ticket } = finding;
    if (integrator && typeof finding.blocking !== 'boolean') fail('INVALID_RESULT', 'part finding blocking must be a boolean');
    const blocker = integrator ? finding.blocking : findingSeverity(finding) === 'BLOCKER';
    const { title, scope, files, depends_on, decision } = object(fix_ticket) ? fix_ticket : {};
    return JSON.parse(JSON.stringify({ id, ...(integrator ? { type, blocking: blocker, evidence, ticket }
      : { severity: findingSeverity(finding), path: file, line, line_text, failure_scenario, rule }), summary,
      ...(blocker ? { ref: `PB-${group.ordinal}-${index + 1}` } : {}),
      fix_ticket: object(fix_ticket) ? { title, scope, files, depends_on, decision: fixDecision(decision) || undefined } : undefined }));
  });
  const part = { id: group.id, ordinal: group.ordinal, paths: group.paths, review_completeness: result.review_completeness,
    limitations: partList(result.limitations, 'limitations'), unresolved_sources: partList(result.unresolved_sources, 'unresolved_sources'),
    summary: result.summary, findings };
  if (part.review_completeness === 'complete' && (part.limitations.length || part.unresolved_sources.length))
    partFormat(`part review_completeness is complete but limitations has ${part.limitations.length} entries and unresolved_sources has `
      + `${part.unresolved_sources.length}; complete requires both lists empty`);
  const bytes = Buffer.byteLength(JSON.stringify(part));
  if (bytes > PART_MAX_BYTES) partFormat(`part result is ${bytes} UTF-8 bytes; the limit is ${PART_MAX_BYTES} bytes: report the most severe findings first`);
  return part;
}
function retryDirection(refusal) {
  return `The host refused your previous answer for this part: ${refusal}. Return the part answer again within every bound and rule above; `
    + 'keep summary a short synopsis and keep evidence in findings.';
}
const readGit = (base, head) => `The packet carries no diff. Read the PR diff yourself with git in the current worktree: git diff ${base}...${head} -- <path> for every changed path listed in role_context.change_metadata.changes, and git show ${head}:<path> for current content. Read a large diff in slices of at most 30 KB (| sed -n 'START,ENDp'). Run only read-only git commands; do not change the worktree, index, refs or remotes.`;
function partDirections({ part, parts, integrator = false, refusal }) {
  return part ? [`You review part ${part.ordinal} of ${part.of} of the phase diff and only the paths in role_context.part.paths. Return one JSON object {part, review_completeness, limitations, unresolved_sources, summary, findings} of at most ${PART_MAX_BYTES} UTF-8 bytes with part copied from role_context.part.id; findings use the reference finding fields. ${PART_BOUNDS} ${COMPLETENESS_RULE} Do not write any file. Do not write to GitHub.`
    + (refusal ? ' ' + retryDirection(refusal) : '')]
    : parts ? ['You are the independent final reviewer. role_context.parts carries each part reviewer\'s completeness, limitations and findings as evidence data. Verify blocking claims and any path you doubt by reading the code with git, then confirm, drop or add findings and own the verdict. ' + (integrator ? 'Do not return passed' : 'Report incomplete') + ' when a part is incomplete or you could not verify a claim. A part counts as reviewed only when its review_completeness is complete with empty limitations and unresolved_sources. Give every part BLOCKER (parts[].findings[].ref) one disposition in dispositions: {ref, disposition: resolved, unresolved or disputed, justification}, with justification non-empty text of at most ' + PART_LIMITS.textBytes + ' UTF-8 bytes; an unresolved one also needs a blocking finding' + (integrator ? '' : ' with a complete fix_ticket') + '. Do not return a coverage field; the host derives it from the parts.' + (integrator ? '' : ' ' + COMPLETENESS_RULE)] : [];
}
async function runParts(groups, { changes, check, part, final }) {
  await check(groups.map(({ id, ordinal, paths }) => ({ id, ordinal, paths, review_completeness: 'complete',
    limitations: [], unresolved_sources: [], summary: 'x'.repeat(PART_MAX_BYTES), findings: [], dispatch_id: 'x'.repeat(64) })));
  const parts = [];
  // @contract: a part-format refusal relaunches that part once; other refusals and the final never retry.
  const attempt = async group => {
    try { return await part(group); }
    catch (error) {
      if (error?.partFormat !== true) throw error;
      try { return await part(group, error.message); }
      catch (retry) { if (retry?.partFormat === true) retry.message += ' (after one format retry)'; throw retry; }
    }
  };
  for (const group of groups) parts.push(await attempt(group));
  assertPathPartition(changes, parts);
  return final(parts);
}
function settleParts(result, parts, complete) {
  const coverage = parts.map((part, index) => ({ partition: index + 1, status: part.review_completeness === 'complete'
    && !part.limitations.length && !part.unresolved_sources.length ? 'reviewed' : 'not-reviewed' }));
  if (complete && coverage.some(entry => entry.status !== 'reviewed'))
    fail('INVALID_RESULT', 'complete review has unreviewed parts: ' + parts.map((part, index) => [part.id || 'part-' + (index + 1),
      [part.review_completeness !== 'complete' ? 'incomplete' : '', part.limitations.length ? 'limitations ' + part.limitations.length : '',
        part.unresolved_sources.length ? 'unresolved_sources ' + part.unresolved_sources.length : ''].filter(Boolean)])
      .filter(([, reasons]) => reasons.length).map(([id, reasons]) => `${id} (${reasons.join(', ')})`).join('; '));
  const refs = parts.flatMap(part => part.findings.map(finding => finding.ref).filter(Boolean));
  const dispositions = result.dispositions ?? [];
  if (!Array.isArray(dispositions)) fail('JUDGMENT_OUTCOME_MISMATCH', 'dispositions must be an array');
  const own = dispositions.filter(entry => refs.includes(entry?.ref));
  for (const entry of own) {
    const refusal = typeof entry.justification === 'string' && entry.justification.trim() !== ''
      && textRefusal(entry.justification, `disposition ${entry.ref} justification`, PART_LIMITS.textBytes);
    if (refusal) fail('JUDGMENT_OUTCOME_MISMATCH', refusal);
  }
  const justified = ref => own.filter(entry => entry.ref === ref && ['resolved', 'unresolved', 'disputed'].includes(entry.disposition)
    && bounded(entry.justification));
  if (refs.some(ref => justified(ref).length !== 1))
    fail('JUDGMENT_OUTCOME_MISMATCH', 'each part BLOCKER needs one justified disposition keyed by its ref');
  return { coverage, refs, own, dispositions };
}
function normalizeFinal(result, parts, options) {
  const { coverage, refs, own, dispositions } = settleParts(result, parts, result.review_completeness === 'complete');
  const normalized = normalizeResult({ ...result, coverage,
    dispositions: dispositions.filter(entry => !refs.includes(entry?.ref)) }, options);
  if (own.some(entry => entry.disposition === 'unresolved') && !normalized.blocking_count)
    fail('JUDGMENT_OUTCOME_MISMATCH', 'an unresolved part BLOCKER requires a blocking finding');
  return own.length ? { ...normalized, part_dispositions: own.map(({ ref, disposition, justification }) => ({ ref, disposition, justification })) } : normalized;
}
function normalizeResult(result, { round, slot, scope, priorFindings = [], readSource, extension = null,
  criteria, criteriaReportOnly = false } = {}) {
  if (!object(result) || !Array.isArray(result.findings) || result.findings.length > 128)
    fail('INVALID_RESULT', 'review requires at most 128 findings');
  if (Object.hasOwn(result, 'review_slot')) fail('INVALID_RESULT', 'review_slot is reserved to the host');
  if (!positive(round) || round > LINEAGE_BOUND || !['full', 'delta'].includes(scope)) fail('INVALID_RESULT', 'invalid review round or scope');
  if (slot !== undefined && slot !== null && !(Number.isSafeInteger(slot) && slot >= 1 && slot <= ROUND_CEILING && slot <= round))
    fail('INVALID_RESULT', 'invalid review slot');
  validateReviewExtension(extension, slot === undefined ? round : slot);
  const { criteria: answered, criteria_gaps: _hostOnly, ...answer } = result;
  const judged = criteria ? judgeCriteria(answered, criteria) : null;
  const claimedLimitations = boundedList(result.limitations, 'limitations');
  const hostLimitations = judged && !criteriaReportOnly ? criterionLimitations(judged) : [];
  const limitations = hostLimitations.length
    ? [...claimedLimitations.slice(0, 128 - hostLimitations.length), ...hostLimitations] : claimedLimitations;
  const unresolvedSources = boundedList(result.unresolved_sources, 'unresolved_sources');
  if (!['complete', 'incomplete'].includes(result.review_completeness)) fail('INVALID_RESULT', 'review_completeness must be complete or incomplete');
  const complete = result.review_completeness === 'complete' && limitations.length === 0 && unresolvedSources.length === 0;
  const stats = { info_dropped: 0, demoted_for_evidence: 0, disagreement_suppressed: 0, citations_unresolved: 0 };
  if (!Array.isArray(priorFindings) || priorFindings.length > 128) fail('INVALID_RESULT', 'prior findings exceed their bound');
  const priorByIdentity = new Map();
  const priorByRef = new Map();
  for (const prior of priorFindings) {
    if (!bounded(prior.ref, 64) || priorByRef.has(prior.ref)) fail('INVALID_RESULT', 'prior finding refs must be unique');
    priorByRef.set(prior.ref, prior);
    if (prior.identity && !prior.criterion) priorByIdentity.set(prior.identity, prior);
  }
  const ids = new Set();
  const returned = [];
  for (const finding of result.findings) {
    if (!object(finding)) fail('INVALID_RESULT', 'finding must be an object');
    const id = requireText(finding.id, 'finding.id', 128);
    if (ids.has(id)) fail('DUPLICATE_FINDING_ID', `duplicate finding id ${id}`);
    ids.add(id);
    let severity = findingSeverity(finding);
    requireText(finding.summary, 'finding.summary');
    const rule = finding.rule === undefined ? 'unlabelled' : finding.rule;
    if (typeof rule !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(rule) || rule.length > 64)
      fail('INVALID_RESULT', 'rule must be a kebab-case label of at most 64 characters');
    if (severity === 'INFO') { stats.info_dropped++; continue; }
    const file = normalizeCitedPath(finding.path), line = positive(finding.line) ? finding.line : null;
    if (typeof finding.failure_scenario === 'string' && Buffer.byteLength(finding.failure_scenario) > 1024)
      fail('INVALID_RESULT', 'failure_scenario exceeds 1024 bytes');
    if (severity === 'BLOCKER' && (!file || !line || !bounded(finding.failure_scenario) || !completeFixTicket(finding.fix_ticket))) {
      severity = 'WARNING'; stats.demoted_for_evidence++;
    }
    const citation = resolveCitation({ path: file, line, quotedText: finding.line_text, readSource });
    if (citation.citation !== 'resolved') stats.citations_unresolved++;
    const prior = citation.identity ? priorByIdentity.get(citation.identity) : null;
    returned.push({ id, rule, severity, path: file, line, summary: finding.summary,
      ...(bounded(finding.failure_scenario) ? { failure_scenario: finding.failure_scenario } : {}),
      ...(severity === 'BLOCKER' ? { fix_ticket: sealedFixTicket(finding.fix_ticket) } : {}),
      ...citation, classification: prior ? 'prior' : 'new', ...(prior ? { ref: prior.ref } : {}), blocking: severity === 'BLOCKER' });
  }
  const dispositionMap = new Map();
  if (result.dispositions !== undefined && !Array.isArray(result.dispositions)) fail('JUDGMENT_OUTCOME_MISMATCH', 'dispositions must be an array');
  if ((result.dispositions || []).length > 128) fail('JUDGMENT_OUTCOME_MISMATCH', 'too many dispositions');
  for (const entry of result.dispositions || []) {
    const prior = priorByRef.get(entry?.ref);
    if (prior?.criterion) continue;
    if (!object(entry) || !prior || prior.severity !== 'BLOCKER' || prior.disagreement || dispositionMap.has(entry.ref)
        || !['resolved', 'unresolved', 'disputed'].includes(entry.disposition)
        || (entry.disposition !== 'resolved' && !bounded(entry.justification))
        || (entry.justification !== undefined && !bounded(entry.justification))
        || (entry.source !== undefined && entry.source !== 'reviewer'))
      fail('JUDGMENT_OUTCOME_MISMATCH', 'each carried BLOCKER needs one valid disposition keyed by ref');
    dispositionMap.set(entry.ref, { ref: entry.ref, disposition: entry.disposition, source: 'reviewer',
      ...(entry.justification === undefined ? {} : { justification: entry.justification }) });
  }
  const matchedRefs = new Set();
  const unmet = (judged && !criteriaReportOnly ? judged.verdicts.filter(entry => entry.verdict === 'not met') : []).map(entry => {
    const finding = criterionFinding(entry);
    const prior = priorFindings.find(value => value.criterion && !matchedRefs.has(value.ref)
      && [value.disagreement_identity, value.stored_identity, value.identity].includes(finding.identity));
    if (!prior) return finding;
    matchedRefs.add(prior.ref);
    return { ...finding, classification: 'prior', ref: prior.ref };
  });
  let findings = returned.filter(finding => finding.classification === 'new');
  for (const prior of priorFindings) {
    const matches = [...returned, ...unmet].filter(finding => finding.ref === prior.ref);
    const carried = () => {
      const { stored_identity, delta_touch, disagreement, disposition, ref, ...finding } = prior;
      return { ...finding, ref, classification: 'prior', citation: prior.identity ? 'resolved' : 'missing',
        identity: prior.identity || null, line_text: prior.identity ? prior.line_text : null,
        occurrence: prior.identity ? prior.occurrence : null, blocking: prior.severity === 'BLOCKER' };
    };
    const matched = matches[0] ? { ...matches[0], ...(prior.disagreement_identity ? { disagreement_identity: prior.disagreement_identity } : {}) } : carried();
    if (prior.disagreement && (prior.stored_identity || prior.disagreement_identity)) {
      dispositionMap.set(prior.ref, { ref: prior.ref, disposition: 'disputed', source: 'recorded_disagreement', justification: prior.disagreement.reason });
      const { fix_ticket, ...finding } = matched;
      findings.push({ ...finding, severity: prior.severity, ...(prior.severity === 'BLOCKER' ? { fix_ticket: prior.fix_ticket, failure_scenario: prior.failure_scenario } : {}),
        disagreement_identity: prior.disagreement_identity || prior.stored_identity,
        suppressed: true, blocking: false, classification: 'prior', ref: prior.ref });
      stats.disagreement_suppressed++;
    } else if (prior.criterion) {
      findings.push(...(judged ? matches : [carried()]));
    } else if (prior.severity === 'BLOCKER') {
      const disposition = dispositionMap.get(prior.ref);
      if (!disposition) fail('JUDGMENT_OUTCOME_MISMATCH', `missing disposition for ${prior.ref}`);
      if (disposition.disposition === 'resolved' && matches.length) fail('JUDGMENT_OUTCOME_MISMATCH', `resolved finding ${prior.ref} was returned again`);
      if (disposition.disposition === 'unresolved') findings.push({ ...matched, severity: 'BLOCKER', blocking: true,
        failure_scenario: prior.failure_scenario, fix_ticket: prior.fix_ticket });
    } else if (prior.identity && !prior.delta_touch) {
      const { fix_ticket, ...finding } = matched;
      findings.push({ ...finding, severity: 'WARNING', blocking: false });
    }
  }
  const before = findings;
  findings = fitFindings(unmet.filter(finding => finding.classification === 'new'), findings);
  const warningsDropped = before.filter(finding => !findings.includes(finding)).length;
  if (findings.length > 128) fail('INVALID_RESULT', 'normalized review exceeds 128 findings');
  const reservedIds = new Set(findings.map(finding => finding.id));
  const finalIds = new Set();
  for (const [index, finding] of findings.entries()) {
    if (finalIds.has(finding.id)) {
      const label = `finding-${index + 1}-${hash(finding.id)}`;
      let candidate = label, suffix = 0;
      while (reservedIds.has(candidate) || finalIds.has(candidate)) candidate = `${label}-${++suffix}`;
      finding.id = candidate;
    }
    finalIds.add(finding.id);
  }
  const blockingCount = findings.filter(finding => finding.blocking).length;
  const verdict = complete ? (blockingCount ? 'needs-fix' : 'pass') : 'incomplete';
  const overridden = judged && (judged.dropped || judged.above || judged.missing.length > 0
    || judged.verdicts.some(entry => entry.verdict === 'not met'));
  if (result.verdict !== undefined && (!VERDICTS.includes(result.verdict) || (!overridden && result.verdict !== verdict)))
    fail('JUDGMENT_OUTCOME_MISMATCH', 'claimed verdict differs from completeness or blocking findings');
  return { ...answer, findings, dispositions: [...dispositionMap.values()], verdict, blocking_count: blockingCount, finding_count: findings.length,
    review_round: round, review_scope: scope, review_completeness: complete ? 'complete' : 'incomplete',
    limitations, unresolved_sources: unresolvedSources, ...stats, ...(warningsDropped ? { warnings_dropped: warningsDropped } : {}),
    ...(judged ? { criteria: judged.verdicts.map(({ criterion: { ticket, index, line_text }, verdict: judgement, evidence }) =>
      ({ ticket, index, verdict: judgement, evidence, line_text })) } : {}),
    ...(judged && (judged.above || judged.missing.length) ? { criteria_gaps: { listed: judged.listed,
      missing: judged.missing.map(({ ticket, index, line_text }) => ({ ticket, index, line_text })) } } : {}),
    ...(extension ? { review_extension: extension } : {}), ...(slot !== undefined ? { review_slot: slot } : {}) };
}
function countableVerdicts({ priorVerdicts, head, isAncestor }) {
  const countable = [], heads = new Set();
  const ordered = priorVerdicts.map((verdict, index) => ({ verdict, index })).sort((a, b) =>
    String(a.verdict.sealed_at || '').localeCompare(String(b.verdict.sealed_at || '')) || a.index - b.index);
  for (const { verdict } of ordered) {
    if ((verdict.head === head || isAncestor(verdict.head, head)) && verdict.review_completeness === 'complete'
        && (verdict.review_scope === 'full' || (verdict.review_scope === 'delta' && heads.has(verdict.prior_head)))) {
      countable.push(verdict); heads.add(verdict.head);
    }
  }
  return countable;
}
function lineageComplete({ verdict, priorVerdicts }) {
  if (verdict.answer_authenticated === false || verdict.review_completeness !== 'complete') return false;
  if (verdict.review_scope === 'full') return true;
  const previous = countableVerdicts({ priorVerdicts: priorVerdicts.filter(entry => entry !== verdict
    && (!verdict.sealed_at || !entry.sealed_at || entry.sealed_at < verdict.sealed_at)), head: verdict.head, isAncestor: () => true });
  return verdict.review_scope === 'delta' && previous.some(entry => entry.head === verdict.prior_head
    && (!verdict.sealed_at || !entry.sealed_at || entry.sealed_at <= verdict.sealed_at));
}
function coverageComplete({ verdict, priorVerdicts, mergeBase, isAncestor }) {
  const ordered = priorVerdicts.filter(entry => entry !== verdict
    && (!verdict.sealed_at || entry.sealed_at < verdict.sealed_at));
  const prove = (entry, earlier) => {
    const material = entry.coverage_range;
    if (entry.answer_authenticated === false || entry.review_completeness !== 'complete' || !material || material.to !== entry.head
        || !material.merge_base || !isAncestor(material.merge_base, entry.head)) return null;
    if (entry.review_scope === 'full') return material.from === material.merge_base ? material.from : null;
    if (entry.review_scope !== 'delta' || material.from !== entry.prior_head
        || !isAncestor(entry.prior_head, entry.head)) return null;
    const previous = countableVerdicts({ priorVerdicts: earlier.filter(value => value.answer_authenticated !== false), head: entry.head, isAncestor }).at(-1);
    if (!previous || previous.head !== entry.prior_head) return null;
    const root = prove(previous, earlier.filter(value => value !== previous
      && value.sealed_at < previous.sealed_at));
    return root && isAncestor(root, material.merge_base) ? root : null;
  };
  const root = prove(verdict, ordered);
  return !!root && isAncestor(root, mergeBase) && isAncestor(mergeBase, verdict.head);
}
function nextRound(options) {
  const verdicts = countableVerdicts(options), used = verdicts.length, spent = options.spent ?? used;
  if (spent >= (options.limit ?? ROUND_CAP)) return { round: null, state: 'limit', rounds_used: used, reason: 'spent' };
  const inherit = used && verdicts.at(-1).answer_authenticated !== false
    && (options.mergeBase === undefined || coverageComplete({ verdict: verdicts.at(-1),
    priorVerdicts: verdicts, mergeBase: options.mergeBase, isAncestor: options.isAncestor }));
  return { round: used + 1, state: 'ready', scope: inherit ? 'delta' : 'full', rounds_used: used,
    priorHead: used ? verdicts.at(-1).head : null, deltaBase: inherit ? verdicts.at(-1).head : null };
}
// @invariant: a record is valid at its base for its current head, or once a countable verdict for it sealed later.
function extensionState({ records, countable, head, baseCommit }) {
  return records.filter(record => record.base_commit === baseCommit && (record.head === head
    || countable.some(verdict => verdict.head === record.head && verdict.sealed_at > record.created_at)));
}
function finalSet(ticketSet) {
  return Array.isArray(ticketSet) && ticketSet.length > 0
    && ticketSet.every(entry => object(entry) && object(entry.evidence) && entry.evidence.status === 'merged');
}
function reviewBudget({ countable, prior = [], head }) {
  const finals = countable.filter(verdict => verdict.review_slot !== null);
  return { lineage: countable.length, finals: finals.length, portions: countable.length - finals.length,
    spent: finals.filter(verdict => verdict.verdict === 'needs-fix').length,
    incompleteOnHead: prior.filter(verdict => verdict.head === head && verdict.review_completeness === 'incomplete'
      && verdict.review_slot !== null).length };
}
function budgetRefusal(budget, portion) {
  if (budget.lineage >= LINEAGE_BOUND) return 'lineage';
  if (portion) return budget.portions >= PORTION_BOUND ? 'portions' : null;
  if (budget.finals >= FINAL_BOUND) return 'ceiling';
  return budget.incompleteOnHead >= INCOMPLETE_BOUND ? 'incomplete' : null;
}
// @contract: the record store is read only once the spent rounds reach ROUND_CAP, and never for a portion.
function roundLookup(options) {
  const countable = countableVerdicts(options), portion = options.portion === true;
  const budget = reviewBudget({ countable, prior: options.priorVerdicts, head: options.head });
  const reason = budgetRefusal(budget, portion);
  const idle = { countable, limit: portion ? LINEAGE_BOUND : ROUND_CAP, extension: null, slot: null, spent: budget.spent, budget };
  if (reason) return { ...idle, round: null, state: 'limit', rounds_used: budget.lineage, reason };
  if (portion) return { ...idle, ...nextRound({ ...options, limit: LINEAGE_BOUND, spent: 0 }) };
  const valid = budget.spent < ROUND_CAP ? [] : extensionState({ ...options, countable, records: options.readRecords() });
  const limit = Math.min(ROUND_CEILING, ROUND_CAP + valid.length), here = valid.find(record => record.head === options.head);
  const extension = here ? { operator: here.operator, at: here.created_at, reason: here.reason } : null;
  const next = nextRound({ ...options, limit, spent: budget.spent });
  const refused = next.state === 'ready' && budget.spent >= ROUND_CAP && !(extension && next.scope === 'delta');
  const result = refused ? { round: null, state: 'limit', rounds_used: next.rounds_used, reason: extension ? 'no-delta' : 'no-record' } : next;
  return { countable, ...result, limit, extension, slot: result.state === 'ready' ? budget.spent + 1 : null, spent: budget.spent, budget };
}
const LIMIT_REASONS = {
  'no-record': 'no extension record bound to this head exists; no further review can launch',
  'no-delta': 'the extended round must be a delta from the last counted review; the coverage chain does not allow one, so no full review will run',
  ceiling: 'eight complete final reviews have run; no further review can launch',
  incomplete: 'two reviews of this head were incomplete; no further review can launch',
  portions: 'the portion reviews of this epic are used up; no further portion can launch',
  lineage: 'the review lineage of this epic is at its bound; no further review can launch',
};
function limitMessage({ limit, reason }) {
  return LIMIT_REASONS[reason] || `${['three', 'four', 'five'][limit - ROUND_CAP]} rounds are spent; no further review can launch`;
}
function repairAllowed(round) { return round === 1 || round === 2; }

function diffPath(value) {
  if (!value.startsWith('"')) return value.split('\t')[0];
  const bytes = [];
  for (let index = 1; index < value.length; index++) {
    const char = value[index];
    if (char === '"') return Buffer.concat(bytes).toString('utf8');
    if (char !== '\\') { bytes.push(Buffer.from(char)); continue; }
    const octal = /^[0-7]{1,3}/.exec(value.slice(index + 1));
    if (octal) { bytes.push(Buffer.from([parseInt(octal[0], 8)])); index += octal[0].length; }
    else { index++; bytes.push(Buffer.from(({t:'\t',n:'\n',r:'\r','\\':'\\','"':'"'})[value[index]] || value[index])); }
  }
  return null;
}

function mapLineThroughDiff(file, line, diffText) {
  if (!positive(line) || !normalizeCitedPath(file) || typeof diffText !== 'string') return { touched: true };
  const lines = diffText.split('\n');
  let selected = false, matched = false, renamed = false, malformed = false;
  let shift = 0, mapped = null, oldEnd = 0, newEnd = 0, oldPath = null;
  for (let index = 0; index < lines.length; index++) {
    const value = lines[index];
    if (value.startsWith('diff --git ')) {
      const rest = value.slice(11);
      const names = /^("(?:\\.|[^"])*"|a\/.*?) ("(?:\\.|[^"])*"|b\/.*)$/.exec(rest);
      const oldName = names && diffPath(names[1]), newName = names && diffPath(names[2]);
      selected = rest === `a/${file} b/${file}` || oldName === 'a/' + file || newName === 'b/' + file;
      oldPath = null;
      if (selected && matched) malformed = true;
      if (selected) matched = true;
      continue;
    }
    if (value.startsWith('--- ')) {
      oldPath = diffPath(value.slice(4));
      if (oldPath === 'a/' + file) { selected = true; matched = true; }
      continue;
    }
    if (value.startsWith('+++ ')) {
      const newPath = diffPath(value.slice(4));
      if (newPath === 'b/' + file || oldPath === 'a/' + file) {
        selected = true; matched = true;
        if (oldPath !== 'a/' + file || newPath !== 'b/' + file) renamed = true;
      }
      continue;
    }
    if (!selected) continue;
    if (/^(?:rename from |rename to |deleted file mode )/.test(value)) { renamed = true; continue; }
    if (/^(?:Binary files |GIT binary patch)/.test(value)) { malformed = true; break; }
    if (!value.startsWith('@@')) continue;
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(value);
    if (!header) { malformed = true; break; }
    const a = Number(header[1]), b = header[2] === undefined ? 1 : Number(header[2]);
    const c = Number(header[3]), d = header[4] === undefined ? 1 : Number(header[4]);
    const oldStart = a + (b === 0 ? 1 : 0), newStart = c + (d === 0 ? 1 : 0);
    if ((b === 0 && d === 0) || ![a,b,c,d,oldStart,newStart].every(Number.isSafeInteger) || oldStart < 1 || newStart < 1
        || oldStart < oldEnd || newStart < newEnd || newStart - oldStart !== shift) { malformed = true; break; }
    let old = oldStart, fresh = newStart, removed = 0, added = 0;
    while (removed < b || added < d) {
      const body = lines[++index];
      if (body === undefined) { malformed = true; break; }
      if (body.startsWith('\\')) continue;
      if (body[0] === ' ') {
        if (old === line) mapped = { line: fresh };
        old++; fresh++; removed++; added++;
      } else if (body[0] === '-') {
        if (old === line) mapped = { touched: true };
        old++; removed++;
      } else if (body[0] === '+') { fresh++; added++; }
      else { malformed = true; break; }
      if (removed > b || added > d) { malformed = true; break; }
    }
    if (malformed) break;
    while (lines[index+1]?.startsWith('\\')) index++;
    const next = lines[index+1];
    if (next && [' ', '+', '-'].includes(next[0]) && !next.startsWith('--- ') && !next.startsWith('+++ ')) { malformed = true; break; }
    if (next?.startsWith('--- ') || next?.startsWith('+++ ')) { malformed = true; break; }
    if (line >= old) shift += d - b;
    else if (mapped === null && line < oldStart) mapped = { line: line + shift };
    oldEnd = old; newEnd = fresh;
    if (line < old && mapped !== null) {
      shift = fresh - old;
    }
  }
  return malformed || renamed ? { touched: true } : mapped || { line: line + shift };
}
function disagreementTargets(priorFindings) {
  const targets = new Map();
  for (const [index, finding] of priorFindings.entries()) {
    if (finding.disagreement_identity) {
      if (targets.has(finding.disagreement_identity)) fail('DISPOSITIONS_INVALID', 'duplicate retained disagreement target');
      targets.set(finding.disagreement_identity, index);
    }
  }
  for (const [index, finding] of priorFindings.entries()) {
    if (!finding.disagreement_identity && finding.stored_identity && !targets.has(finding.stored_identity))
      targets.set(finding.stored_identity, index);
  }
  return targets;
}
function carryPriorFindings({ priorFindings, deltaDiff, disagreements = {}, readSource }) {
  const sealed = Array.isArray(priorFindings) ? { findings: priorFindings, dispositions: [] } : priorFindings;
  if (!object(sealed) || !Array.isArray(sealed.findings) || sealed.findings.length > 128) fail('INVALID_RESULT', 'prior findings must be a sealed index');
  const entries = disagreements instanceof Map ? disagreements : disagreements.entries || disagreements;
  const carried = sealed.findings.map((finding, index) => {
    const storedIdentity = finding.citation === 'resolved' ? finding.identity : null;
    const entry = { id: finding.id, rule: finding.rule || 'unlabelled', severity: finding.severity, path: finding.path, line: finding.line,
      line_text: finding.line_text, occurrence: finding.occurrence, summary: finding.summary, failure_scenario: finding.failure_scenario,
      ...(finding.severity === 'BLOCKER' ? { fix_ticket: finding.fix_ticket } : {}),
      disposition: (sealed.dispositions || []).find(value => value.ref === finding.ref)?.disposition || finding.disposition || null,
      ref: 'P-' + String(index+1).padStart(2,'0'), delta_touch: false, stored_identity: storedIdentity, identity: null,
      ...(finding.disagreement_identity ? { disagreement_identity: finding.disagreement_identity } : {}),
      ...(finding.criterion ? { criterion: finding.criterion } : {}), disagreement: null };
    if (!storedIdentity) return entry;
    const mapped = mapLineThroughDiff(finding.path, finding.line, deltaDiff);
    if (mapped.touched) return { ...entry, delta_touch: true };
    const citation = resolveCitation({ path: finding.path, line: mapped.line, quotedText: finding.line_text, readSource });
    return { ...entry, line: mapped.line, ...(citation.citation === 'resolved'
      ? { line_text: citation.line_text, occurrence: citation.occurrence, identity: citation.identity }
      : { delta_touch: true }) };
  });
  const targets = disagreementTargets(carried);
  for (const [identity, disagreement] of entries instanceof Map ? entries : Object.entries(entries)) {
    const index = targets.get(identity);
    if (index === undefined) continue;
    carried[index].disagreement_identity = identity;
    carried[index].disagreement = { reason: disagreement.reason, recorded_by: disagreement.recorded_by };
  }
  return carried;
}
function parseDisagreements(text, { priorFindings }) {
  const invalid = message => fail('DISPOSITIONS_INVALID', message);
  if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) invalid('disagreements exceed 64 KiB');
  let file;
  try { file = JSON.parse(text); } catch { invalid('disagreements must be valid JSON'); }
  if (!object(file) || file.schema !== 'shipyard.code-review-disagreements.v1' || !Array.isArray(file.entries) || file.entries.length > 128
      || Object.keys(file).some(key => !['schema','entries'].includes(key))) invalid('invalid disagreements schema');
  const earlier = disagreementTargets(priorFindings);
  const entries = {};
  for (const entry of file.entries) {
    if (!object(entry) || !normalizeCitedPath(entry.path) || !bounded(entry.line_text) || !normalizeSourceLine(entry.line_text)
        || !positive(entry.occurrence) || !bounded(entry.reason) || !bounded(entry.recorded_by,128)
        || Object.keys(entry).some(key => !['path','line_text','occurrence','reason','recorded_by'].includes(key))) invalid('invalid disagreement entry');
    const identity = lineIdentity({ path: entry.path, lineText: entry.line_text, ordinal: entry.occurrence });
    if (entries[identity]) invalid('duplicate disagreement identity');
    if (!earlier.has(identity)) fail('DISPOSITION_TARGET_UNKNOWN', 'The entry names no finding of the latest review; a line the fix changed is no longer carried, so the entry can be deleted.');
    entries[identity] = { ...entry, path: normalizeCitedPath(entry.path), line_text: normalizeSourceLine(entry.line_text), identity };
  }
  return entries;
}
function loadDisagreements({ projectRoot, phaseDirName, priorFindings, readFile }) {
  if (typeof projectRoot !== 'string' || !/^\d+-[A-Za-z0-9._-]+$/.test(phaseDirName || '') || typeof readFile !== 'function')
    fail('DISPOSITIONS_INVALID', 'disagreements need a project root, phase directory and bounded reader');
  let file;
  try { file = readFile(path.join(projectRoot,'.planning/phases',phaseDirName,'code-review-disagreements.json'),65536); }
  catch (error) { if (error.code === 'ENOENT') return { entries: {}, dispositions_digest: null }; fail('DISPOSITIONS_INVALID','cannot read regular disagreements file'); }
  if (file === null) return { entries: {}, dispositions_digest: null };
  if (!object(file) || !file.stat || file.stat.isSymbolicLink() || !file.stat.isFile() || file.stat.size > 65536)
    fail('DISPOSITIONS_INVALID','disagreements must be a regular file of at most 64 KiB');
  const text = Buffer.isBuffer(file.text) ? file.text.toString('utf8') : file.text;
  return { entries: parseDisagreements(text,{priorFindings}), dispositions_digest: hash(text) };
}
function assemblePacket({ subject, identity, exactDiff, integrationBase, ticketSet, planAcceptance, priorFindings, round, changeMetadata, referenceDigest, part, parts, groups }) {
  if (part) { priorFindings = []; changeMetadata = { changes: part.changes }; }
  if (!object(identity) || identity.id !== subject) fail('JUDGMENT_IDENTITY_MISMATCH','packet identity differs from subject');
  for (const [key,value] of Object.entries({exact_diff:exactDiff,integration_base:integrationBase,ticket_set:ticketSet,plan_acceptance:planAcceptance,prior_findings:priorFindings}))
    if (value === undefined || value === null) fail('MISSING_JUDGMENT_CONTEXT',`packet requires ${key}`);
  if (!Array.isArray(priorFindings) || priorFindings.length > 128)
    fail('INVALID_RESULT', 'original normalization findings exceed their bound');
  const focused = { review_contract: CONTRACT_ID };
  for (const key of ['repository','id','pr','head','base_commit','merge_base','base_tree','ticket_set_digest']) {
    if (identity[key] === undefined || identity[key] === null) fail('MISSING_JUDGMENT_CONTEXT',`packet identity requires ${key}`);
    focused[key] = identity[key];
  }
  return { review_contract: CONTRACT_ID, focused, subject, exact_diff: exactDiff, integration_base: integrationBase,
    ticket_set: ticketSet, plan_acceptance: planAcceptance,
    normalization_inputs: { prior_findings: structuredClone(priorFindings) },
    prior_findings: priorFindings.map(({ identity: _identity, stored_identity: _stored, disagreement_identity: _disagreement, ...finding }) => finding),
    review_round: round.round, review_scope: round.scope, prior_head: round.priorHead || null,
    ...(round.extension ? { review_extension: round.extension } : {}),
    ...(round.slot !== undefined ? { review_slot: round.slot } : {}),
    change_metadata: changeMetadata, contract_digest: contractDigest(referenceDigest),
    ...(part ? { part: { id: part.id, ordinal: part.ordinal, of: groups.length, paths: part.paths } } : {}), ...(parts?.length ? { parts } : {}) };
}
function reuseKey({ head, baseCommit, contractDigest: contract }) { return hash(['code-review',head,baseCommit,contract].join('\n')); }
module.exports = { FIX_DECISION_CHANGES, FIX_DECISION_TOUCHES, fixDecision, PORTION_OWED_PERCENT, changeWeight, portionOwed, CONTRACT_ID, ROUND_CAP, ROUND_CEILING, LINEAGE_BOUND, PORTION_BOUND, FINAL_BOUND, INCOMPLETE_BOUND, finalSet, reviewBudget, validateReviewExtension, extensionState, limitMessage, PART_BUDGET, PART_MAX_BYTES, PART_LIMITS, PART_SCHEMA, RESULT_MAX_BYTES, RESULT_BOUND, COMPLETENESS_RULE, pathGroups, assertPathPartition, normalizePart, settleParts, normalizeFinal, readGit, partDirections, runParts, SOURCE_MAX_BYTES, SEVERITIES, VERDICTS, contractDigest, normalizeResult,
  normalizeSourceLine, normalizeCitedPath, lineIdentity, resolveCitation, createSourceReader, countableVerdicts,
  lineageComplete, coverageComplete, nextRound, roundLookup, repairAllowed, mapLineThroughDiff, carryPriorFindings, parseDisagreements, loadDisagreements,
  assemblePacket, reuseKey, oneLine, CRITERIA_MAX, CRITERION_EVIDENCE_BYTES, criterionAnchors, expectedCriteria, criterionOptions };
