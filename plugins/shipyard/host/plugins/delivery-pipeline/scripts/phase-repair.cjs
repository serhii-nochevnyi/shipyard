'use strict';

const core = require('./code-review-core.cjs');
const pathOwner = require('./path-owner.cjs');
const adrIngest = require('./adr-ingest.cjs');

// @invariant: Classification fails closed: whatever is not proven in-phase and decision-neutral goes to the human.

const SOURCES = Object.freeze(['code-review', 'integrator', 'arch-review', 'epic-ci', 'shared-cause']);
const REASONS = Object.freeze([
  'fix_ticket_incomplete', 'fix_ticket_too_large', 'files_invalid', 'files_outside_phase', 'decision_missing',
  'decision_changed', 'decision_unsure', 'adr_unresolved', 'adr_without_labels', 'label_unknown', 'adr_outdated',
  'no_fix_ticket',
]);
const TITLE_MAX_BYTES = 256;
const SCOPE_MAX_BYTES = 16384;
const FILES_MAX = 64;
const PATH_MAX_BYTES = 512;
const SUMMARY_MAX = 300;
const PATH_PATTERN = /^[A-Za-z0-9._@+=~%-]+(?:\/[A-Za-z0-9._@+=~%-]+)*$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SOURCE_ARGUMENTS = Object.freeze([
  ['code-review', 'codeReview'], ['integrator', 'integrator'], ['arch-review', 'archReview'],
  ['epic-ci', 'epicCi'], ['shared-cause', 'sharedCause'],
]);

const bytes = (value) => Buffer.byteLength(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function sentence(text) {
  const flat = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= SUMMARY_MAX) return flat;
  return `${flat.slice(0, SUMMARY_MAX - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…`;
}

function show(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);
  return `a ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value} entry`;
}

function validPath(entry) {
  if (typeof entry !== 'string' || bytes(entry) > PATH_MAX_BYTES || !PATH_PATTERN.test(entry)) return false;
  if (entry.split('/').some((segment) => segment === '.' || segment === '..')) return false;
  const parsed = pathOwner.parse(entry);
  return !parsed.error && parsed.kind === 'file';
}

function normalizeFiles(files) {
  const valid = new Set();
  const invalid = [];
  for (const entry of Array.isArray(files) ? files : []) {
    const stripped = typeof entry === 'string' && entry.startsWith('./') ? entry.slice(2) : entry;
    if (validPath(stripped)) valid.add(stripped);
    else invalid.push(entry);
  }
  return { files: [...valid].sort(), invalid };
}

function refuse(source, id, reason, summary) {
  const text = typeof id === 'string' ? id : '';
  return { human: { key: `${source}:${text}`, source, id: text, reason, summary: sentence(summary) } };
}

function missingField(ticketLike) {
  if (!isText(ticketLike.title)) return 'title';
  if (!isText(ticketLike.scope)) return 'scope';
  if (!Array.isArray(ticketLike.files) || ticketLike.files.length === 0) return 'files list';
  const depends = ticketLike.depends_on;
  if (depends !== undefined && (!Array.isArray(depends) || depends.some((entry) => typeof entry !== 'string' || !ID_PATTERN.test(entry)))) {
    return 'depends_on list';
  }
  return null;
}

function oversizeField(ticketLike) {
  const depends = ticketLike.depends_on || [];
  if (bytes(ticketLike.title.trim()) > TITLE_MAX_BYTES) return `a title over ${TITLE_MAX_BYTES} bytes`;
  if (bytes(ticketLike.scope.trim()) > SCOPE_MAX_BYTES) return `a scope over ${SCOPE_MAX_BYTES} bytes`;
  if (ticketLike.files.length > FILES_MAX) return `more than ${FILES_MAX} files`;
  if (ticketLike.files.some((entry) => typeof entry === 'string' && bytes(entry) > PATH_MAX_BYTES)) return `a path over ${PATH_MAX_BYTES} bytes`;
  if (depends.length > FILES_MAX || depends.some((entry) => bytes(entry) > PATH_MAX_BYTES)) return 'an oversize depends_on list';
  return null;
}

function build(source, id, ticketLike, signature) {
  if (!isText(id)) return refuse(source, null, 'fix_ticket_incomplete', `A ${source} item has no id.`);
  if (!isObject(ticketLike)) return refuse(source, id, 'fix_ticket_incomplete', `The ${source} item ${id} carries no fix ticket.`);
  const missing = missingField(ticketLike);
  if (missing) return refuse(source, id, 'fix_ticket_incomplete', `The ${source} item ${id} has no usable ${missing}.`);
  const oversize = oversizeField(ticketLike);
  if (oversize) return refuse(source, id, 'fix_ticket_too_large', `The ${source} item ${id} has ${oversize}; it was not truncated.`);
  const { files, invalid } = normalizeFiles(ticketLike.files);
  if (invalid.length > 0) {
    return refuse(source, id, 'files_invalid', `The ${source} item ${id} lists ${show(invalid[0])}, which is not an exact plain file path.`);
  }
  return {
    fix: {
      key: `${source}:${id}`,
      source,
      id,
      title: ticketLike.title.trim(),
      scope: ticketLike.scope.trim(),
      files,
      depends_on: [...new Set(ticketLike.depends_on || [])].sort(),
      decision: core.fixDecision(ticketLike.decision),
      signature: isText(signature) ? signature : null,
    },
  };
}

function fromCodeReview(item) {
  return build('code-review', isObject(item) ? item.finding_id : undefined, item, null);
}

function fromIntegrator(finding) {
  if (!isObject(finding)) return refuse('integrator', null, 'fix_ticket_incomplete', 'An integrator finding is not an object.');
  if (finding.type !== 'fix-ticket' && finding.type !== 'fix') return null;
  return build('integrator', finding.id, finding.fix_ticket, null);
}

function fromArchReview(finding) {
  if (!isObject(finding)) return refuse('arch-review', null, 'fix_ticket_incomplete', 'An architecture finding is not an object.');
  const detail = isText(finding.summary) ? `: ${finding.summary}` : '.';
  if (finding.type === 'adr-outdated') {
    return refuse('arch-review', finding.id, 'adr_outdated', `Architecture finding ${finding.id} says an ADR is outdated; only a human can change a decision${detail}`);
  }
  if (finding.type !== 'violation') return null;
  if (finding.fix_ticket !== undefined && finding.fix_ticket !== null) return build('arch-review', finding.id, finding.fix_ticket, null);
  if (finding.blocking === false) return null;
  return refuse('arch-review', finding.id, 'no_fix_ticket', `Architecture violation ${finding.id} blocks the phase and carries no fix ticket${detail}`);
}

function fromCi(source) {
  return (item) => build(source, isObject(item) ? item.id : undefined, item, isObject(item) ? item.signature : null);
}

const EXTRACTORS = Object.freeze({
  'code-review': fromCodeReview,
  integrator: fromIntegrator,
  'arch-review': fromArchReview,
  'epic-ci': fromCi('epic-ci'),
  'shared-cause': fromCi('shared-cause'),
});

function collect(inputs) {
  const given = inputs === undefined ? {} : inputs;
  if (!isObject(given)) throw new TypeError('collect: the argument must be an object of source arrays');
  const lists = SOURCE_ARGUMENTS.map(([source, name]) => {
    const list = given[name] === undefined ? [] : given[name];
    if (!Array.isArray(list)) throw new TypeError(`collect: ${name} must be an array`);
    return [source, list];
  });
  const fixes = [];
  const human = [];
  const seen = new Set();
  for (const [source, list] of lists) {
    for (const item of list) {
      const outcome = EXTRACTORS[source](item);
      if (!outcome) continue;
      const entry = outcome.fix || outcome.human;
      if (entry.id !== '') {
        if (seen.has(entry.key)) continue;
        seen.add(entry.key);
      }
      (outcome.fix ? fixes : human).push(entry);
    }
  }
  return { fixes, human };
}

function labelsOf(id, candidates, read) {
  const candidate = typeof id === 'string' ? candidates.find((entry) => entry.id === id) : undefined;
  if (!candidate) return null;
  let text;
  try {
    text = read(candidate.name);
  } catch {
    return null;
  }
  return typeof text === 'string' ? adrIngest.decisionLabels(text) : null;
}

function adrLabels(ids, { names, read } = {}) {
  if (!Array.isArray(ids)) throw new TypeError('adrLabels: ids must be an array');
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string') || typeof read !== 'function') {
    throw new TypeError('adrLabels: names must be an array of file names and read a function');
  }
  const { candidates } = adrIngest.namedAdrs([ids.map(String).join('\n')], names);
  return Object.fromEntries(ids.map((id) => [id, labelsOf(id, candidates, read)]));
}

function classify(fix, context) {
  const { declarations, adrLabels: labels, extraOwned } = isObject(context) ? context : {};
  const owners = [declarations, extraOwned].flatMap((list) => (Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : []));
  const no = (reason, detail) => ({ admit: false, reason, detail: sentence(detail) });
  const listed = isObject(fix) ? fix.files : undefined;
  if (!Array.isArray(listed) || listed.length === 0) return no('files_invalid', 'The fix lists no files.');
  const { files, invalid } = normalizeFiles(listed);
  if (invalid.length > 0) return no('files_invalid', `The fix lists ${show(invalid[0])}, which is not an exact plain file path.`);
  const outside = files.find((file) => !owners.some((owner) => pathOwner.owns(owner, file)));
  if (outside !== undefined) return no('files_outside_phase', `File ${show(outside)} is owned by no ticket of the phase.`);
  const decision = core.fixDecision(fix.decision);
  if (decision === null) return no('decision_missing', 'The fix carries no valid decision record.');
  if (decision.changes === 'changed') return no('decision_changed', 'The fix changes a recorded decision.');
  if (decision.changes === 'unsure') return no('decision_unsure', 'The fix does not say whether it changes a recorded decision.');
  for (const { adr, label } of decision.touches) {
    const known = isObject(labels) && Object.hasOwn(labels, adr) ? labels[adr] : null;
    if (!Array.isArray(known)) return no('adr_unresolved', `${adr} has no committed decision record to check against.`);
    if (known.length === 0) return no('adr_without_labels', `${adr} prints no decision labels, so ${label} cannot be checked.`);
    if (!known.includes(label)) return no('label_unknown', `${label} is not a decision of ${adr}.`);
  }
  return { admit: true, reason: null, detail: 'Every file is owned by the phase and no recorded decision changes.' };
}

module.exports = { SOURCES, REASONS, TITLE_MAX_BYTES, SCOPE_MAX_BYTES, FILES_MAX, PATH_MAX_BYTES, normalizeFiles, collect, adrLabels, classify };
