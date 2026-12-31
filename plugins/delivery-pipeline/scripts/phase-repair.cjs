'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const core = require('./code-review-core.cjs');
const pathOwner = require('./path-owner.cjs');
const adrIngest = require('./adr-ingest.cjs');
const architectureTarget = require('./architecture-target.cjs');
const runController = require('./run-controller.cjs');
const { parseFrontmatter } = require('./frontmatter.cjs');
const { verificationBullets } = require('./host-verification.cjs');
const { subjectViolations } = require('./pr-hygiene.cjs');
const { ciOrLockPath } = require('./graph-dir.cjs');
const { isGreen, isPdfReviewCheck, stateBucket } = require('./check-state.cjs');
const { loadConfig } = require('./pipeline-config.cjs');

// @invariant: Classification fails closed: whatever is not proven in-phase and decision-neutral goes to the human.

const SOURCES = Object.freeze(['code-review', 'integrator', 'arch-review', 'epic-ci', 'shared-cause', 'pdf-review']);
const REASONS = Object.freeze([
  'fix_ticket_incomplete', 'fix_ticket_too_large', 'files_invalid', 'files_outside_phase', 'decision_missing',
  'decision_changed', 'decision_unsure', 'adr_unresolved', 'adr_without_labels', 'label_unknown', 'adr_outdated',
  'no_fix_ticket',
]);
const ADMIT_REASONS = Object.freeze(['epic_membership_fixed', 'validation_failed']);
const CI_REASONS = Object.freeze(['epic_ci_unreadable', 'unknown_signature', 'no_file', 'attempts_exhausted']);
const PDF_REASONS = Object.freeze(['pdf_review_unknown_id', 'pdf_review_degraded', 'pdf_review_report_invalid']);
const HUMAN_REASONS = Object.freeze([...REASONS, ...ADMIT_REASONS, ...CI_REASONS, ...PDF_REASONS]);
const SCHEMA = 'shipyard.phase-repair.v1';
const GRAPH_MAX_BYTES = 8 * 1024 * 1024;
const PLAN_MAX_BYTES = 256 * 1024;
const SOURCES_MAX_BYTES = 1024 * 1024;
const PDF_REPORT_MAX_BYTES = 4 * 1024 * 1024;
const BULLETS_MAX = 8;
const CRITERION_TITLE_BYTES = 200;
const CRITERION_FILES = 3;
const VALIDATOR_TIMEOUT_MS = 120000;
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const VERBS = Object.freeze({
  admit: Object.freeze({ flags: ['--phase', '--graph', '--sources', '--repo', '--pdf-review-report'], required: ['--phase', '--graph', '--sources'] }),
  'ci-causes': Object.freeze({ flags: ['--phase', '--graph', '--repo', '--max-attempts'], required: ['--phase', '--graph'] }),
});
const CI_VERB = 'ci-causes';
const DEFAULT_MAX_ATTEMPTS = 5;
const GH_TIMEOUT_MS = 60000;
const GH_MAX_BUFFER = 8 * 1024 * 1024;
const GH_LOG_KEEP = 200000;
const GH_CHECK_FIELDS = 'name,state,bucket,link,workflow';
const JOB_LINK = /actions\/runs\/(\d+)\/job\/(\d+)/;
const CI_FILES_MAX = 4;
const CI_FILES_ASKED_MAX = 64;
const CAUSE_CLASS_MAX = 64;
const HEAD_PATTERN = /^[0-9a-f]{40}$/;
const LOG_TOKEN_SEPARATORS = /[\s"'`<>()[\]{},;:|]+/;
const FALLBACK_TITLE = 'Repair the reviewed change';
const TITLE_MAX_BYTES = 256;
const SCOPE_MAX_BYTES = 16384;
const FILES_MAX = 64;
const PATH_MAX_BYTES = 512;
const SUMMARY_MAX = 300;
const PATH_PATTERN = /^[A-Za-z0-9._@+=~%-]+(?:\/[A-Za-z0-9._@+=~%-]+)*$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CI_SOURCES = Object.freeze(['epic-ci', 'shared-cause']);
const SOURCE_ARGUMENTS = Object.freeze([
  ['code-review', 'codeReview'], ['integrator', 'integrator'], ['arch-review', 'archReview'],
  ['epic-ci', 'epicCi'], ['shared-cause', 'sharedCause'], ['pdf-review', 'pdfReview'],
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

const isCount = (value) => Number.isSafeInteger(value) && value > 0;

// @invariant: a report counts as complete only when every expected source reported and none is listed as degraded.
function pdfReportState(report) {
  if (!isObject(report) || !Array.isArray(report.findings)) return 'invalid';
  const { sources } = report;
  if (!isObject(sources) || !isCount(sources.expected) || sources.expected !== sources.reported) return 'degraded';
  const listed = sources.degraded === undefined ? [] : sources.degraded;
  return Array.isArray(listed) && listed.length === 0 ? 'valid' : 'degraded';
}

function pdfExtractor(report) {
  const state = pdfReportState(report);
  const ids = state === 'valid' ? new Set(report.findings.filter(isObject).map((entry) => entry.id)) : null;
  return (item) => {
    const id = isObject(item) ? item.id : undefined;
    if (state === 'invalid') return refuse('pdf-review', id, 'pdf_review_report_invalid', `The pdf-review report is not usable, so item ${show(id)} was not turned into a repair ticket.`);
    if (state === 'degraded') return refuse('pdf-review', id, 'pdf_review_degraded', `The pdf-review run was incomplete, so item ${show(id)} was not turned into a repair ticket.`);
    if (isText(id) && !ids.has(id)) return refuse('pdf-review', id, 'pdf_review_unknown_id', `The pdf-review report has no finding ${show(id)}, so no repair ticket was opened for it.`);
    return build('pdf-review', id, isObject(item) ? item.fix_ticket : undefined, null);
  };
}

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
  const extractors = { ...EXTRACTORS, 'pdf-review': pdfExtractor(given.pdfReviewReport) };
  for (const [source, list] of lists) {
    for (const item of list) {
      const outcome = extractors[source](item);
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

class ArgumentError extends Error {}

const argumentError = (name, detail, verb = 'admit') => new ArgumentError(`${verb}: ${name} ${detail}`);
const byKey = (left, right) => Number(left.key > right.key) - Number(left.key < right.key);
const strings = (list) => (Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : []);
const touches = (left, right) => left.some((a) => right.some((b) => pathOwner.mayIntersect(a, b)));
const pad = (number) => String(number).padStart(2, '0');

function directoryOrNull(value) {
  try {
    const real = fs.realpathSync(value);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function realDirectory(value, name, verb) {
  if (!isText(value) || !path.isAbsolute(value)) throw argumentError(name, 'must be an absolute path', verb);
  const real = directoryOrNull(value);
  if (real === null) throw argumentError(name, 'must be an existing directory', verb);
  return real;
}

function locate({ projectRoot, graphDir, phaseDir, phase, repo }, verb = 'admit') {
  const root = realDirectory(projectRoot, 'projectRoot', verb);
  const graph = realDirectory(graphDir, 'graphDir', verb);
  if (graph !== path.join(root, '.planning', 'graph')) {
    throw argumentError('graphDir', 'must be the .planning/graph directory of projectRoot', verb);
  }
  const phaseReal = realDirectory(phaseDir, 'phaseDir', verb);
  const named = /^(\d+)-[A-Za-z0-9._-]+$/.exec(path.basename(phaseReal));
  if (!named || path.dirname(phaseReal) !== path.join(root, '.planning', 'phases')) {
    throw argumentError('phaseDir', 'must be a phase directory directly under .planning/phases', verb);
  }
  if (!Number.isSafeInteger(phase) || phase < 1) throw argumentError('phase', 'must be a positive integer', verb);
  if (Number(named[1]) !== phase) throw argumentError('phase', `must be the number of ${path.basename(phaseReal)}`, verb);
  if (repo !== null && !(typeof repo === 'string' && REPO_PATTERN.test(repo))) throw argumentError('repo', 'must be null or owner/name', verb);
  return { root, phaseReal, prefix: named[1] };
}

function collectSources(sources) {
  try {
    return collect(sources);
  } catch (error) {
    if (error instanceof TypeError) throw argumentError('sources', `is not usable: ${error.message}`);
    throw error;
  }
}

function defaultReadEpic(graphDir, phase) {
  return runController.createRunController().readEpic(runController.bindEpic({ graphDir, phase }));
}

// @invariant: A failed or unclear epic read counts as bound, so a fixed membership never gains a member.
function epicBound(readEpic, graphDir, phase) {
  try {
    const view = readEpic(graphDir, phase);
    return !(isObject(view) && view.owner === null);
  } catch {
    return true;
  }
}

function held(fix, reason, detail) {
  return { key: fix.key, source: fix.source, id: fix.id, reason, summary: sentence(detail) };
}

function outcome(phase, bound, admitted, human) {
  return { schema: SCHEMA, phase, bound, admitted, human: [...human].sort(byKey) };
}

function readGraph(graph, verb = 'admit') {
  const file = path.join(graph, 'tickets.json');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > GRAPH_MAX_BYTES) throw new Error(`${verb}: tickets.json must be a regular file of at most 8 MiB`);
  const original = fs.readFileSync(file);
  const parsed = JSON.parse(original.toString('utf8'));
  if (!isObject(parsed)) throw new Error(`${verb}: tickets.json must hold a JSON object`);
  return { file, original, graph: parsed };
}

function readOptional(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function restore(file, original) {
  const now = readOptional(file);
  if (original === null) {
    if (now !== null) fs.rmSync(file, { force: true });
    return;
  }
  if (now === null || !now.equals(original)) fs.writeFileSync(file, original);
}

function labelsFor(root, fixes) {
  const ids = [...new Set(fixes.flatMap((fix) => (fix.decision ? fix.decision.touches.map((entry) => entry.adr) : [])))];
  if (ids.length === 0) return {};
  const dir = path.join(root, '.planning', 'architecture');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  return adrLabels(ids, { names, read: (name) => fs.readFileSync(path.join(dir, name), 'utf8') });
}

function planTextOf(root, row) {
  if (!isObject(row) || typeof row.plan !== 'string') return null;
  const file = path.resolve(root, row.plan);
  const inside = path.relative(path.join(root, '.planning', 'phases'), file);
  if (inside === '' || inside.split(path.sep)[0] === '..' || path.isAbsolute(inside)) return null;
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= PLAN_MAX_BYTES ? fs.readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

function requirementsOf(text) {
  const listed = text === null ? undefined : parseFrontmatter(text).data?.requirements;
  return Array.isArray(listed) ? listed.filter((entry) => typeof entry === 'string' && ID_PATTERN.test(entry)) : [];
}

function nextNumber(phaseReal, prefix) {
  const own = new RegExp(`^${prefix}-(\\d+)-PLAN\\.md$`);
  const numbers = fs.readdirSync(phaseReal).map((name) => own.exec(name)).filter(Boolean).map((match) => Number(match[1]));
  return Math.max(0, ...numbers) + 1;
}

function titleOf(fix) {
  const flat = fix.title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/["\\#]/g, '').replace(/\s+/g, ' ').trim();
  if (flat !== '' && subjectViolations(flat).length === 0) return flat;
  const [first, ...others] = fix.files;
  const named = `Repair ${path.posix.basename(first)}${others.length > 0 ? ` and ${others.length} more` : ''}`;
  return subjectViolations(named).length === 0 ? named : FALLBACK_TITLE;
}

function criterionOf(requirements, fixTitle, files) {
  const line = core.oneLine(fixTitle, CRITERION_TITLE_BYTES);
  const more = files.length > CRITERION_FILES ? ` and ${files.length - CRITERION_FILES} more files` : '';
  const change = line === '' ? `to ${files.slice(0, CRITERION_FILES).join(', ')}${more}` : `"${line}"`;
  return `- ${requirements.join(', ')}: the change ${change} is present in the diff.`;
}

// @security: the Goal is block-quoted; outside it, reviewer text is only the one cleaned line in the criterion.
function blockQuote(text) {
  return text
    .replace(/\r\n|[\r\u0085\u2028\u2029\u000b\u000c]/g, '\n')
    .replace(/[\u0000-\u0009\u000e-\u001f\u007f-\u009f]/g, ' ')
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`));
}

function renderPlan({ prefix, number, title, dependsOn, files, requirements, ticket, repo, scope, bullets, fixTitle }) {
  const quoted = (list) => `[${list.map((entry) => `"${entry}"`).join(', ')}]`;
  const verification = bullets.length > 0 ? ['', '## Verification commands', '', ...bullets.map((bullet) => `- \`${bullet}\``)] : [];
  return `${[
    '---', `phase: ${prefix}`, `plan: "${number}"`, `title: "${title}"`, 'type: implementation', `depends_on: ${quoted(dependsOn)}`,
    'files_modified:', ...files.map((file) => `  - "${file}"`), `requirements: ${quoted(requirements)}`,
    'delivery:', `  ticket: ${ticket}`, '  risk: low', '  human_checkpoint: false', ...(repo === null ? [] : [`  repo: "${repo}"`]), '---',
    '## Goal', '', ...blockQuote(scope), '', '## Scope', '', ...files.map((file) => `- \`${file}\``), '',
    '## Acceptance criteria', '', criterionOf(requirements, fixTitle, files),
    ...verification,
  ].join('\n')}\n`;
}

function failureDetail(result) {
  const lines = `${result.stderr || ''}\n${result.stdout || ''}`.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const bullet = lines.find((line) => line.startsWith('- '));
  if (bullet !== undefined) return bullet.slice(2);
  if (lines.length > 0) return lines[0];
  return result.error ? result.error.message : 'it exited without a message';
}

function validateGraph(root) {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'validate-graph.cjs')], {
    cwd: root, encoding: 'utf8', timeout: VALIDATOR_TIMEOUT_MS,
  });
  return result.status === 0 ? null : `The graph validator refused the new plans: ${failureDetail(result)}`;
}

function planAdmissions({ fixes, rows, root, phaseReal, prefix, repo, declarations, labels }) {
  const readText = new Map();
  const textOf = ([id, row]) => {
    if (!readText.has(id)) readText.set(id, planTextOf(root, row));
    return readText.get(id);
  };
  const admitted = [];
  const human = [];
  let number = nextNumber(phaseReal, prefix);
  for (const fix of [...fixes].sort(byKey)) {
    // @security: only a CI source may name a lock or CI file outside the phase, file by file; the item cannot widen it.
    const extraOwned = CI_SOURCES.includes(fix.source) ? fix.files.filter((file) => ciOrLockPath(file)) : [];
    const verdict = classify(fix, { declarations, adrLabels: labels, extraOwned });
    if (!verdict.admit) {
      human.push(held(fix, verdict.reason, verdict.detail));
      continue;
    }
    const owners = rows.filter(([, row]) => strings(row.files).some((decl) => fix.files.some((file) => pathOwner.owns(decl, file))));
    const requirementRows = owners.length > 0 ? owners : rows;
    const requirements = [...new Set(requirementRows.flatMap((owner) => requirementsOf(textOf(owner))))].sort();
    if (requirements.length === 0) {
      human.push(held(fix, 'validation_failed', 'No requirement could be found for the files of this fix, so no plan was written.'));
      continue;
    }
    const bullets = [...new Set(owners.flatMap((owner) => (textOf(owner) === null ? [] : verificationBullets(textOf(owner)))))].slice(0, BULLETS_MAX);
    const ticket = `T-${prefix}-${pad(number)}`;
    const dependsOn = [...new Set([
      ...fix.depends_on,
      ...rows.filter(([, row]) => touches(strings(row.files), fix.files)).map(([id]) => id),
      ...admitted.filter((earlier) => touches(earlier.fix.files, fix.files)).map((earlier) => earlier.ticket),
    ])].filter((id) => ID_PATTERN.test(id)).sort();
    const file = path.join(phaseReal, `${prefix}-${pad(number)}-PLAN.md`);
    const text = renderPlan({
      prefix, number: pad(number), title: titleOf(fix), dependsOn, files: fix.files, requirements, ticket, repo, scope: fix.scope, bullets, fixTitle: fix.title,
    });
    admitted.push({ fix, ticket, file, text, dependsOn, requirements });
    number += 1;
  }
  return { admitted, human };
}

function writeAndValidate({ admitted, root, graphFile, graphOriginal }) {
  const yamlFile = path.join(path.dirname(graphFile), 'tickets.yaml');
  const yamlOriginal = readOptional(yamlFile);
  const written = [];
  const undo = () => {
    for (const file of written) fs.rmSync(file, { force: true });
    restore(graphFile, graphOriginal);
    restore(yamlFile, yamlOriginal);
  };
  try {
    for (const entry of admitted) {
      fs.writeFileSync(entry.file, entry.text, { flag: 'wx' });
      written.push(entry.file);
    }
    const refusal = validateGraph(root);
    if (refusal === null) return null;
    undo();
    return refusal;
  } catch (error) {
    undo();
    throw error;
  }
}

function admit(args, deps = {}) {
  if (!isObject(args)) throw argumentError('arguments', 'must be an object');
  const { projectRoot, graphDir, phaseDir, phase, sources } = args;
  const repo = args.repo === undefined ? null : args.repo;
  const { root, phaseReal, prefix } = locate({ projectRoot, graphDir, phaseDir, phase, repo });
  const { fixes, human: collected } = collectSources(sources);
  const readEpic = isObject(deps) && typeof deps.readEpic === 'function' ? deps.readEpic : defaultReadEpic;
  if (epicBound(readEpic, graphDir, phase)) {
    const reason = 'An epic record fixes the members of this run, or it cannot be read, so the fix is not added as a ticket.';
    return outcome(phase, true, [], [...collected, ...fixes.map((fix) => held(fix, 'epic_membership_fixed', reason))]);
  }
  const { file: graphFile, original: graphOriginal, graph } = readGraph(path.join(root, '.planning', 'graph'));
  const rows = architectureTarget.phaseRows(graph, phase, repo);
  const planned = planAdmissions({
    fixes, rows, root, phaseReal, prefix, repo, declarations: rows.flatMap(([, row]) => strings(row.files)), labels: labelsFor(root, fixes),
  });
  const human = [...collected, ...planned.human];
  if (planned.admitted.length === 0) return outcome(phase, false, [], human);
  const refusal = writeAndValidate({ admitted: planned.admitted, root, graphFile, graphOriginal });
  if (refusal !== null) {
    return outcome(phase, false, [], [...human, ...planned.admitted.map((entry) => held(entry.fix, 'validation_failed', refusal))]);
  }
  const entries = planned.admitted.map((entry) => ({
    key: entry.fix.key,
    ticket: entry.ticket,
    plan: path.relative(root, entry.file).split(path.sep).join('/'),
    files: entry.fix.files,
    depends_on: entry.dependsOn,
    requirements: entry.requirements,
  }));
  return outcome(phase, false, entries, human);
}

const failureSignature = () => require('./failure-signature.cjs');

function trimDots(token) {
  let end = token.length;
  while (end > 0 && token[end - 1] === '.') end -= 1;
  return token.slice(0, end);
}

// @security: a name read from a log is asked about only once it is an exact in-repo path with no dot segment.
function ciFiles(log, { exists } = {}) {
  if (typeof exists !== 'function') throw new TypeError('ciFiles: exists must be a function');
  const names = new Set();
  for (const raw of String(log).split(LOG_TOKEN_SEPARATORS)) {
    const token = trimDots(raw.startsWith('./') ? raw.slice(2) : raw);
    if (validPath(token) && ciOrLockPath(token)) names.add(token);
  }
  const found = [];
  let asked = 0;
  for (const name of [...names].sort()) {
    if (found.length === CI_FILES_MAX || asked === CI_FILES_ASKED_MAX) break;
    asked += 1;
    if (exists(name)) found.push(name);
  }
  return found;
}

function repoFile(root) {
  return (name) => {
    try {
      const full = path.join(root, name);
      if (!fs.lstatSync(full).isFile()) return false;
      const inside = path.relative(root, fs.realpathSync(full));
      return inside !== '' && inside.split(path.sep)[0] !== '..' && !path.isAbsolute(inside);
    } catch {
      return false;
    }
  };
}

function execGh(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
}

const textOf = (value) => (typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : null);

function checkRows(run, args) {
  let text;
  try {
    text = textOf(run('gh', args));
  } catch (error) {
    text = isObject(error) || error instanceof Error ? textOf(error.stdout) : null;
  }
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function ghFailure(args, run = execGh) {
  if (!isObject(args)) throw new TypeError('ghFailure: the argument must be an object');
  const repo = args.repo === undefined ? null : args.repo;
  if (!Number.isSafeInteger(args.pr) || args.pr < 1) throw new TypeError('ghFailure: pr must be a positive integer');
  if (repo !== null && !(typeof repo === 'string' && REPO_PATTERN.test(repo))) throw new TypeError('ghFailure: repo must be null or owner/name');
  if (typeof run !== 'function') throw new TypeError('ghFailure: run must be a function');
  const scope = repo === null ? [] : ['--repo', repo];
  const rows = checkRows(run, ['pr', 'checks', String(args.pr), ...scope, '--json', GH_CHECK_FIELDS]);
  if (rows === null) return null;
  const [failing] = rows
    .filter((row) => isObject(row) && typeof row.name === 'string' && stateBucket(row) === 'fail' && !isPdfReviewCheck(row))
    .sort((left, right) => Number(left.name > right.name) - Number(left.name < right.name));
  const link = failing !== undefined && typeof failing.link === 'string' ? JOB_LINK.exec(failing.link) : null;
  if (link === null) return null;
  let log;
  try {
    log = textOf(run('gh', ['run', 'view', link[1], '--job', link[2], '--log-failed', ...scope]));
  } catch {
    return null;
  }
  return log === null ? null : { job: failing.name, log: log.slice(-GH_LOG_KEEP).replace(/^[\udc00-\udfff]/, '') };
}

const boardRow = (board, id) => (Object.hasOwn(board, id) && isObject(board[id]) ? board[id] : null);

function readBoard(graph) {
  const file = path.join(graph, 'delivery-state.json');
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  if (!stat.isFile() || stat.size > GRAPH_MAX_BYTES) throw new Error(`${CI_VERB}: delivery-state.json must be a regular file of at most 8 MiB`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${CI_VERB}: delivery-state.json is not valid JSON: ${error.message}`);
  }
  const rows = isObject(parsed) && parsed.tickets ? parsed.tickets : parsed;
  if (!isObject(rows)) throw new Error(`${CI_VERB}: delivery-state.json must hold a JSON object`);
  return rows;
}

function selectEpic(rows, board) {
  const open = [];
  for (const [id] of rows) {
    const row = boardRow(board, id);
    const proof = row === null ? null : row.epic_pr;
    if (isObject(proof) && proof.state === 'OPEN' && Number.isSafeInteger(proof.number) && proof.number > 0) open.push(proof);
  }
  const highest = (list) => list.reduce((chosen, proof) => (chosen === null || proof.number > chosen.number ? proof : chosen), null);
  const headed = highest(open.filter((proof) => typeof proof.head === 'string' && HEAD_PATTERN.test(proof.head)));
  if (headed !== null) return headed;
  const unheaded = highest(open);
  return unheaded === null ? null : { number: unheaded.number, head: null, checks: null };
}

function tally(checks, name) {
  const value = checks[name] === undefined ? 0 : checks[name];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function epicOf(proof) {
  if (proof === null) return { state: 'none', pr: null, head: null };
  const { number: pr, head, checks } = proof;
  if (head === null || !isObject(checks) || checks.unavailable) return { state: 'unreadable', pr, head };
  const counts = ['failing', 'pending', 'cancelled'].map((name) => tally(checks, name));
  if (counts.includes(null)) return { state: 'unreadable', pr, head };
  if (isGreen(checks)) return { state: 'green', pr, head };
  const [failing, pending, cancelled] = counts;
  return { state: failing > 0 && pending === 0 && cancelled === 0 ? 'red' : 'running', pr, head };
}

function configuredAttempts(root) {
  const value = loadConfig(root).config.max_attempts;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_ATTEMPTS;
}

const hold = (source, id, reason, summary) => refuse(source, id, reason, summary).human;
const bySignature = ([left], [right]) => Number(left > right) - Number(left < right);

function readLogged(readFailure, query) {
  let failure;
  try {
    failure = readFailure(query);
  } catch {
    return null;
  }
  return isObject(failure) && typeof failure.job === 'string' && typeof failure.log === 'string' ? failure : null;
}

function liveSiblings(holds, board) {
  const live = new Map();
  for (const [id, entry] of Object.entries(holds)) {
    const row = boardRow(board, id);
    const checks = row === null ? null : row.checks;
    const standing = entry.reason === 'siblings' && row !== null && row.status === 'pr-open'
      && isObject(checks) && Number.isSafeInteger(checks.failing) && checks.failing > 0
      && typeof row.head_sha === 'string' && row.head_sha.toLowerCase() === entry.head.toLowerCase();
    if (standing) live.set(entry.signature, (live.get(entry.signature) || 0) + 1);
  }
  return live;
}

function scopeOf({ cause, job, reporter }) {
  const kind = cause.error_class === '' ? 'unclassified' : cause.error_class;
  const check = job === null ? 'a CI check' : `the ${sentence(job)} check`;
  return `${reporter} a ${kind} failure in ${check}; repair its cause in the listed files.`;
}

function readEpicFailure({ epic, repo, root, graph, readFailure, signatures }) {
  const { computeSignature, isUnknownSignature, recordCause } = signatures;
  const id = String(epic.pr);
  const failure = readLogged(readFailure, { pr: epic.pr, repo });
  if (failure === null) {
    return { human: hold('epic-ci', id, 'epic_ci_unreadable', `The failing check log of epic pull request ${id} could not be read, so no repair ticket was opened.`) };
  }
  const signed = computeSignature(failure.log, failure.job);
  if (isUnknownSignature(signed.signature)) {
    return { human: hold('epic-ci', id, 'unknown_signature', `The failing check log of epic pull request ${id} matches no known failure signature, so no repair ticket was opened.`) };
  }
  recordCause(graph, {
    signature: signed.signature, ticket: null, head: epic.head, file: validPath(signed.file) ? signed.file : '',
    error_class: signed.error_class.slice(0, CAUSE_CLASS_MAX), base: { pr: epic.pr, head: epic.head },
  });
  return { signature: signed.signature, job: failure.job, files: ciFiles(failure.log, { exists: repoFile(root) }) };
}

// @invariant: a cause is repaired only while none of its repair tickets is open and its attempts are under the bound.
function ciCauses(args, deps = {}) {
  if (!isObject(args)) throw argumentError('arguments', 'must be an object', CI_VERB);
  const { projectRoot, graphDir, phaseDir, phase } = args;
  const repo = args.repo === undefined ? null : args.repo;
  const { root } = locate({ projectRoot, graphDir, phaseDir, phase, repo }, CI_VERB);
  const maxAttempts = args.maxAttempts === undefined ? configuredAttempts(root) : args.maxAttempts;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw argumentError('maxAttempts', 'must be a positive integer', CI_VERB);
  const given = isObject(deps) ? deps : {};
  const readFailure = typeof given.readFailure === 'function' ? given.readFailure : (query) => ghFailure(query);
  const signatures = failureSignature();
  const { causeHolds, clearBase, readCauses, recordRepair } = signatures;
  const graph = path.join(root, '.planning', 'graph');
  const { graph: document } = readGraph(graph, CI_VERB);
  const rows = architectureTarget.phaseRows(document, phase, repo);
  const tickets = isObject(document.tickets) ? document.tickets : {};
  const board = readBoard(graph);
  const epic = epicOf(selectEpic(rows, board));
  const epicKey = `epic-ci:${epic.pr}`;
  const human = [];
  const waiting = [];
  const jobs = new Map();
  const logFiles = new Map();
  const epicCauses = new Set();
  const open = (cause) => {
    const last = cause.repair.tickets.at(-1);
    if (last === undefined || !Object.hasOwn(tickets, last)) return false;
    const row = boardRow(board, last);
    return row === null || row.status !== 'merged';
  };

  if (epic.state === 'green' || epic.state === 'none') clearBase(graph, { head: null });
  if (epic.state === 'running') waiting.push({ key: epicKey, reason: 'epic_checks_running' });
  if (epic.state === 'unreadable') waiting.push({ key: epicKey, reason: 'epic_checks_unavailable' });
  if (epic.state === 'red') {
    clearBase(graph, { head: epic.head });
    const standing = Object.entries(readCauses(graph))
      .filter(([, cause]) => cause.base !== null && cause.base.head.toLowerCase() === epic.head && open(cause))
      .map(([signature]) => signature);
    for (const signature of standing) epicCauses.add(signature);
    if (standing.length === 0) {
      const read = readEpicFailure({ epic, repo, root, graph, readFailure, signatures });
      if (read.human) {
        human.push(read.human);
      } else {
        epicCauses.add(read.signature);
        jobs.set(read.signature, read.job);
        logFiles.set(read.signature, read.files);
      }
    }
  }

  const live = liveSiblings(causeHolds(graph, tickets), board);
  const causes = Object.entries(readCauses(graph))
    .filter(([signature]) => epicCauses.has(signature) || live.has(signature)).sort(bySignature);
  const fixes = [];
  for (const [signature, cause] of causes) {
    const source = epicCauses.has(signature) ? 'epic-ci' : 'shared-cause';
    if (open(cause)) {
      waiting.push({ key: `${source}:${signature}`, reason: 'repair_in_flight' });
    } else if (cause.repair.attempts >= maxAttempts) {
      human.push(hold(source, signature, 'attempts_exhausted', `This failure was repaired ${cause.repair.attempts} times and is still reported, so a person has to look at it.`));
    } else {
      const { files } = normalizeFiles([cause.file, ...(logFiles.get(signature) || [])].filter((name) => name !== ''));
      if (files.length === 0) {
        human.push(hold(source, signature, 'no_file', 'The failure names no file this repository holds, so no repair ticket can say what to change.'));
        continue;
      }
      const count = live.get(signature) || 0;
      const reporter = source === 'epic-ci' ? 'The epic pull request reports' : `${count} ${count === 1 ? 'ticket reports' : 'tickets report'}`;
      // @invariant: a repair title leads with its cause and attempt; a branch keeps only 40 slug characters.
      fixes.push({
        source,
        id: signature,
        title: `Repair CI ${signature.slice(0, 8)} attempt ${cause.repair.attempts + 1} in ${path.posix.basename(files[0])}`,
        scope: scopeOf({ cause, job: jobs.has(signature) ? jobs.get(signature) : null, reporter }),
        files,
        depends_on: [],
        decision: { touches: [], changes: 'none' },
        signature,
      });
    }
  }

  const planned = fixes.length === 0
    ? { admitted: [], human: [] }
    : admit({
      projectRoot, graphDir, phaseDir, phase, repo,
      sources: {
        epicCi: fixes.filter((fix) => fix.source === 'epic-ci'),
        sharedCause: fixes.filter((fix) => fix.source === 'shared-cause'),
      },
    }, { readEpic: given.readEpic });
  for (const entry of planned.admitted) {
    const { signature } = fixes.find((fix) => `${fix.source}:${fix.id}` === entry.key);
    try {
      recordRepair(graph, { signature, ticket: entry.ticket });
    } catch (error) {
      throw new Error(`${CI_VERB}: ticket ${entry.ticket} was written but its repair could not be counted: ${error.message}`);
    }
  }
  return {
    schema: SCHEMA, phase, epic, admitted: planned.admitted, human: [...human, ...planned.human].sort(byKey), waiting: waiting.sort(byKey),
  };
}

const USAGE = 'usage: phase-repair admit <phase-directory> --phase N --graph <graph-dir> --sources <file> [--repo owner/name]'
  + ' [--pdf-review-report <file>] | phase-repair ci-causes <phase-directory> --phase N --graph <graph-dir> [--repo owner/name] [--max-attempts N]';

function parseFlags(flags, { flags: allowed, required }) {
  const values = new Map();
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index];
    const value = flags[index + 1];
    if (!allowed.includes(flag)) throw new ArgumentError(`unknown argument ${show(flag)}; ${USAGE}`);
    if (values.has(flag)) throw new ArgumentError(`${flag} is given twice`);
    if (typeof value !== 'string' || value.startsWith('--')) throw new ArgumentError(`${flag} needs a value`);
    values.set(flag, value);
  }
  for (const flag of required) {
    if (!values.has(flag)) throw new ArgumentError(`${flag} is required; ${USAGE}`);
  }
  return values;
}

function readSourcesFile(file) {
  let text;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > SOURCES_MAX_BYTES) throw new ArgumentError(`--sources must be a file of at most ${SOURCES_MAX_BYTES} bytes`);
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error instanceof ArgumentError) throw error;
    throw new ArgumentError('--sources cannot be read');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ArgumentError('--sources is not valid JSON');
  }
  if (!isObject(parsed)) throw new ArgumentError('--sources must hold a JSON object');
  return parsed;
}

function readPdfReport(file) {
  let text;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > PDF_REPORT_MAX_BYTES) throw new ArgumentError(`--pdf-review-report must be a regular file of at most ${PDF_REPORT_MAX_BYTES} bytes`);
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error instanceof ArgumentError) throw error;
    throw new ArgumentError('--pdf-review-report cannot be read');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ArgumentError('--pdf-review-report is not valid JSON');
  }
}

function positiveInteger(flag, text) {
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) throw new ArgumentError(`${flag} must be a positive integer`);
  return Number(text);
}

function parseCommand(argv) {
  const verb = Array.isArray(argv) ? argv[0] : undefined;
  if (typeof verb !== 'string' || !Object.hasOwn(VERBS, verb)) throw new ArgumentError(`the first argument must be admit or ci-causes; ${USAGE}`);
  const [, phaseDir, ...flags] = argv;
  if (typeof phaseDir !== 'string' || phaseDir.startsWith('--')) throw new ArgumentError(`the phase directory is required; ${USAGE}`);
  const values = parseFlags(flags, VERBS[verb]);
  const phase = positiveInteger('--phase', values.get('--phase'));
  const graphDir = path.resolve(values.get('--graph'));
  if (path.basename(graphDir) !== 'graph' || path.basename(path.dirname(graphDir)) !== '.planning') {
    throw new ArgumentError('--graph must be the .planning/graph directory of the project');
  }
  const repo = values.has('--repo') ? values.get('--repo') : null;
  if (repo !== null && !REPO_PATTERN.test(repo)) throw new ArgumentError('--repo must be owner/name');
  const common = { projectRoot: path.dirname(path.dirname(graphDir)), graphDir, phaseDir: path.resolve(phaseDir), phase, repo };
  if (verb === CI_VERB) {
    return { verb, args: values.has('--max-attempts') ? { ...common, maxAttempts: positiveInteger('--max-attempts', values.get('--max-attempts')) } : common };
  }
  const sources = readSourcesFile(path.resolve(values.get('--sources')));
  if (values.has('--pdf-review-report')) {
    if (Object.hasOwn(sources, 'pdfReviewReport')) throw new ArgumentError('the pdf-review report is named both by --pdf-review-report and in --sources');
    sources.pdfReviewReport = readPdfReport(path.resolve(values.get('--pdf-review-report')));
  }
  return { verb, args: { ...common, sources } };
}

function run(argv, io = {}) {
  const { stdout, stderr, deps } = io;
  try {
    const { verb, args } = parseCommand(argv);
    const result = verb === CI_VERB ? ciCauses(args, deps) : admit(args, deps);
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`phase-repair: ${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof ArgumentError ? 2 : 1;
  }
}

module.exports = {
  SOURCES, REASONS, ADMIT_REASONS, CI_REASONS, PDF_REASONS, HUMAN_REASONS, TITLE_MAX_BYTES, SCOPE_MAX_BYTES, FILES_MAX, PATH_MAX_BYTES,
  normalizeFiles, collect, adrLabels, classify, admit, ciFiles, ghFailure, ciCauses, run,
};

if (require.main === module) process.exitCode = run(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr });
