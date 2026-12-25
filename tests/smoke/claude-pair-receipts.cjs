'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const SCRIPTS = path.join(ROOT, 'plugins/delivery-pipeline/scripts');
const { CLAUDE_MODEL_ALIASES } = require(path.join(SCRIPTS, 'runtime-adapters.cjs'));
const { POLICY_VERSION } = require(path.join(SCRIPTS, 'model-policy.cjs'));

const SCHEMA = 'shipyard.release-pair-evidence.v1';
const DEFAULT_OUT = path.join('docs', 'audits', 'phase58', 'release-evidence.json');
const PROMPT = 'Reply with exactly: shipyard-pair-ok';
const TICKET = 'T-58-49-pair-receipts';
const PHASE = 58;
const USAGE = 'usage: claude-pair-receipts.cjs --validate <file> | --live --worktree <scratch-worktree> [--out <file>]';

// @invariant: every pair model is read from CLAUDE_MODEL_ALIASES; this file names no model id.
const SPECS = Object.freeze([
  { key: 'sonnet-low', modelKey: 'sonnet', effort: 'low', role: 'pr-sentinel', signals: {} },
  { key: 'sonnet-medium', modelKey: 'sonnet', effort: 'medium', role: 'executor', signals: {} },
  { key: 'sonnet-high', modelKey: 'sonnet', effort: 'high', role: 'ci-fix', signals: {} },
  { key: 'sonnet-xhigh', modelKey: 'sonnet', effort: 'xhigh', role: 'executor', signals: { critical: true } },
  { key: 'opus-high', modelKey: 'opus', effort: 'high', role: 'arch-review', signals: { critical: true } },
]);
const REQUIRED_KEYS = Object.freeze(SPECS.map((spec) => spec.key));

const TOP_FIELDS = Object.freeze(['schema', 'policy_version', 'source_head', 'pairs']);
const ROW_FIELDS = Object.freeze([
  'key', 'model', 'effort', 'role', 'dispatch_id', 'receipt_file', 'compliance', 'requested', 'applied', 'observed',
]);
const STRING_FIELDS = Object.freeze(['model', 'effort', 'role', 'dispatch_id', 'receipt_file', 'compliance']);
const STAGES = Object.freeze(['requested', 'applied', 'observed']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

function pairs() {
  return SPECS.map((spec) => {
    const model = CLAUDE_MODEL_ALIASES[spec.modelKey];
    if (typeof model !== 'string' || model === '') {
      throw new Error(`CLAUDE_MODEL_ALIASES has no ${spec.modelKey} model`);
    }
    return Object.freeze({
      key: spec.key,
      model,
      effort: spec.effort,
      role: spec.role,
      signals: Object.freeze({ ...spec.signals }),
    });
  });
}

function validateRow(entry, index, context) {
  const { errors, expected, seen, ids } = context;
  const slot = `pairs[${index}]`;
  if (!isObject(entry)) {
    errors.push(`${slot} must be an object`);
    return;
  }
  const label = nonEmptyString(entry.key) ? entry.key : slot;
  for (const field of Object.keys(entry)) {
    if (!ROW_FIELDS.includes(field)) errors.push(`${label}: unexpected field ${JSON.stringify(field)}`);
  }
  if (typeof entry.key !== 'string') errors.push(`${label}: key must be a string`);
  for (const field of STRING_FIELDS) {
    if (typeof entry[field] !== 'string') errors.push(`${label}: ${field} must be a string`);
  }
  if (typeof entry.key === 'string') {
    if (seen.has(entry.key)) errors.push(`${label}: repeated key`);
    else seen.add(entry.key);
    const want = expected.get(entry.key);
    if (!want) {
      errors.push(`${label}: unexpected pair`);
    } else {
      for (const field of ['model', 'effort', 'role']) {
        if (typeof entry[field] === 'string' && entry[field] !== want[field]) {
          errors.push(`${label}: ${field} must be ${JSON.stringify(want[field])}`);
        }
      }
    }
  }
  if (typeof entry.dispatch_id === 'string') {
    const id = entry.dispatch_id;
    if (id.trim() === '') {
      errors.push(`${label}: dispatch_id must not be empty`);
    } else {
      if (/[\s\u0000-\u001f\u007f/\\]/.test(id)) errors.push(`${label}: dispatch_id must be a plain identifier`);
      if (ids.has(id)) errors.push(`${label}: dispatch_id repeats the one recorded for ${ids.get(id)}`);
      else ids.set(id, label);
    }
  }
  if (typeof entry.receipt_file === 'string') {
    const file = entry.receipt_file;
    if (file.trim() === '' || file === '.' || file === '..' || /[\u0000-\u001f\u007f/\\]/.test(file)) {
      errors.push(`${label}: receipt_file must be a plain file name`);
    }
  }
  if (typeof entry.compliance === 'string' && entry.compliance !== 'verified') {
    errors.push(`${label}: compliance must be "verified"`);
  }
  for (const stage of STAGES) {
    const value = entry[stage];
    if (!isObject(value)) {
      errors.push(`${label}: ${stage} must be an object`);
      continue;
    }
    for (const field of Object.keys(value)) {
      if (field !== 'model' && field !== 'effort') errors.push(`${label}: unexpected ${stage} field ${JSON.stringify(field)}`);
    }
    for (const field of ['model', 'effort']) {
      if (typeof value[field] !== 'string') errors.push(`${label}: ${stage}.${field} must be a string`);
      else if (typeof entry[field] === 'string' && value[field] !== entry[field]) {
        errors.push(`${label}: ${stage}.${field} differs from the row ${field}`);
      }
    }
  }
}

function validateEvidence(evidence, options) {
  if (!isObject(evidence)) return { ok: false, errors: ['evidence must be a JSON object'] };
  let expected;
  try {
    expected = new Map(pairs().map((pair) => [pair.key, pair]));
  } catch (error) {
    return { ok: false, errors: [`the pair list cannot be derived: ${error.message}`] };
  }
  const policyVersion = isObject(options) && options.policyVersion !== undefined
    ? options.policyVersion
    : POLICY_VERSION;
  const errors = [];
  for (const field of Object.keys(evidence)) {
    if (!TOP_FIELDS.includes(field)) errors.push(`unexpected field ${JSON.stringify(field)}`);
  }
  if (evidence.schema !== SCHEMA) errors.push(`schema must be ${JSON.stringify(SCHEMA)}`);
  if (evidence.policy_version !== policyVersion) {
    errors.push(`policy_version must be ${JSON.stringify(policyVersion)}`);
  }
  if (typeof evidence.source_head !== 'string' || !/^[0-9a-f]{40}$/.test(evidence.source_head)) {
    errors.push('source_head must be 40 lowercase hex characters');
  }
  if (!Array.isArray(evidence.pairs)) {
    errors.push('pairs must be an array');
    return { ok: false, errors };
  }
  const context = { errors, expected, seen: new Set(), ids: new Map() };
  evidence.pairs.forEach((entry, index) => validateRow(entry, index, context));
  for (const key of REQUIRED_KEYS) {
    if (!context.seen.has(key)) errors.push(`${key}: missing pair`);
  }
  return { ok: errors.length === 0, errors };
}

function parseArguments(argv) {
  if (!Array.isArray(argv)) return { error: 'arguments must be an array' };
  if (argv.length === 2 && argv[0] === '--validate' && argv[1] !== '' && !argv[1].startsWith('--')) {
    return { mode: 'validate', file: argv[1] };
  }
  if (argv[0] === '--live') {
    const values = {};
    for (let index = 1; index < argv.length; index += 2) {
      const flag = argv[index];
      const value = argv[index + 1];
      if ((flag !== '--worktree' && flag !== '--out') || typeof value !== 'string'
          || value === '' || value.startsWith('--') || values[flag] !== undefined) {
        return { error: 'invalid --live arguments' };
      }
      values[flag] = value;
    }
    if (values['--worktree'] === undefined) return { error: '--live requires --worktree' };
    return { mode: 'live', worktree: values['--worktree'], out: values['--out'] };
  }
  return { error: 'unknown arguments' };
}

function validateFile(file, out, err) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    err(`release evidence: cannot read ${file}: ${error.code || error.message}\n`);
    return 1;
  }
  let evidence;
  try {
    evidence = JSON.parse(text);
  } catch (_) {
    err(`release evidence: ${file} is not valid JSON\n`);
    return 1;
  }
  const result = validateEvidence(evidence, { policyVersion: POLICY_VERSION });
  if (!result.ok) {
    for (const message of result.errors) err(`release evidence: ${message}\n`);
    return 1;
  }
  out('release evidence ok\n');
  return 0;
}

function defaultGit(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10000 });
  return { status: result.status, stdout: result.stdout || '' };
}

function refuseScratch(worktree, root, git) {
  let real;
  try {
    real = fs.realpathSync(path.resolve(worktree));
  } catch (_) {
    return { reason: 'scratch_worktree_unavailable' };
  }
  let rootReal;
  try {
    rootReal = fs.realpathSync(root);
  } catch (_) {
    rootReal = path.resolve(root);
  }
  if (real === rootReal) return { reason: 'scratch_worktree_is_repository_root' };
  const top = git(['rev-parse', '--show-toplevel'], real);
  if (top.status !== 0 || path.resolve(top.stdout.trim()) !== real) return { reason: 'scratch_worktree_not_git_root' };
  const status = git(['status', '--porcelain', '--untracked-files=all'], real);
  if (status.status !== 0 || status.stdout !== '') return { reason: 'scratch_worktree_not_clean' };
  return { real, baseline: status.stdout };
}

function runtimeFor(io) {
  const hostModule = io.probe && io.createHost ? null : require(path.join(SCRIPTS, 'claude-runtime-host.cjs'));
  const adapterModule = io.dispatch ? null : require(path.join(SCRIPTS, 'claude-dispatch-adapter.cjs'));
  return {
    probe: io.probe || (() => hostModule.probeClaudeRuntime()),
    createHost: io.createHost || hostModule.createClaudeRuntimeHost,
    dispatch: io.dispatch || adapterModule.createClaudeWorkflowDispatch,
  };
}

function pairFailure(check, detail) {
  return Object.assign(new Error(detail), { pairCheck: check });
}

function isFile(file) {
  try {
    return fs.lstatSync(file).isFile();
  } catch (_) {
    return false;
  }
}

async function recordPair(pair, context) {
  const runId = `run-${pair.key}-${crypto.randomUUID()}`;
  const recorderDir = path.join(context.stateRoot, runId);
  const scope = {
    run_id: runId,
    ticket: TICKET,
    phase: PHASE,
    worktree: context.worktree,
    runtime: 'claude',
    provider: 'anthropic',
  };
  const host = context.createHost({ scope, probe: context.probe, recorderDir, transcriptDir: null });
  const dispatched = await context.dispatch({
    host,
    agent: host.agent,
    prompt: PROMPT,
    role: pair.role,
    model: pair.model,
    effort: pair.effort,
    signals: { ...pair.signals },
    agentOptions: { readOnly: true },
    dispatchId: `pair-${pair.key}-${crypto.randomUUID()}`,
    context: { ticket: TICKET, run_id: runId, worktreePath: context.worktree, runtime: 'claude', provider: 'anthropic' },
  });
  const receipt = dispatched && dispatched.receipt;
  if (!isObject(receipt) || receipt.compliance !== 'verified' || !nonEmptyString(receipt.dispatch_id)) {
    throw pairFailure('receipt_not_verified', 'the dispatch did not return a verified application receipt');
  }
  for (const [field, expected] of [
    ['requested_model', pair.model], ['requested_effort', pair.effort],
    ['applied_model', pair.model], ['applied_effort', pair.effort],
  ]) {
    if (receipt[field] !== expected) {
      throw pairFailure('receipt_selection_mismatch', `receipt ${field} was ${JSON.stringify(receipt[field])}, expected ${expected}`);
    }
  }
  const stored = host.recorder.getVerifiedRecord(receipt.dispatch_id);
  if (!stored || !isDeepStrictEqual(stored.receipt, receipt)) {
    throw pairFailure('receipt_not_durable', 'the verified receipt was not durably recorded');
  }
  const receiptKey = crypto.createHash('sha256').update(receipt.dispatch_id).digest('hex');
  const receiptFile = path.join(recorderDir, `record-${receiptKey}.json`);
  if (!isFile(receiptFile)) {
    throw pairFailure('receipt_not_durable', 'the verified receipt file is missing');
  }
  const observed = host.applicationEvidence({ result: dispatched.result });
  for (const [field, expected] of [
    ['applied_model', pair.model], ['observed_model', pair.model],
    ['applied_effort', pair.effort], ['observed_effort', pair.effort],
  ]) {
    if (!isObject(observed) || observed[field] !== expected) {
      const actual = isObject(observed) ? observed[field] : undefined;
      throw pairFailure('selection_mismatch', `${field} was ${JSON.stringify(actual)}, expected ${expected}`);
    }
  }
  return {
    key: pair.key,
    model: pair.model,
    effort: pair.effort,
    role: pair.role,
    dispatch_id: receipt.dispatch_id,
    receipt_file: path.basename(receiptFile),
    compliance: receipt.compliance,
    requested: { model: receipt.requested_model, effort: receipt.requested_effort },
    applied: { model: receipt.applied_model, effort: receipt.applied_effort },
    observed: { model: observed.observed_model, effort: observed.observed_effort },
  };
}

// @contract: the evidence file is written once, after every pair verified, and holds ids and file names only.
function writeEvidence(file, evidence) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch (_) {}
    throw error;
  }
}

async function live(parsed, io, out, err) {
  const root = io.root || ROOT;
  const git = io.git || defaultGit;
  const scratch = refuseScratch(parsed.worktree, root, git);
  if (scratch.reason) {
    err(`refused: ${scratch.reason}\n`);
    return 1;
  }
  const head = git(['rev-parse', 'HEAD'], root);
  const sourceHead = head.status === 0 ? head.stdout.trim() : '';
  if (!/^[0-9a-f]{40}$/.test(sourceHead)) {
    err('refused: source_head_unavailable\n');
    return 1;
  }
  const runtime = runtimeFor(io);
  const probe = runtime.probe();
  if (!isObject(probe) || probe.status !== 'available') {
    err(`unavailable: ${isObject(probe) && probe.reason ? probe.reason : 'runtime_unavailable'}\n`);
    return 1;
  }
  const context = {
    worktree: scratch.real,
    probe,
    createHost: runtime.createHost,
    dispatch: runtime.dispatch,
    stateRoot: io.stateRoot || path.join(os.homedir(), '.local', 'state', 'shipyard', 'claude-pair-receipts'),
  };
  const rows = [];
  for (const pair of pairs()) {
    let row;
    try {
      row = await recordPair(pair, context);
    } catch (error) {
      const check = error.pairCheck || (typeof error.code === 'string' ? error.code : 'dispatch_failed');
      err(`refused ${pair.key}: ${check}: ${error && error.message ? error.message : error}\n`);
      return 1;
    }
    const status = git(['status', '--porcelain', '--untracked-files=all'], scratch.real);
    if (status.status !== 0 || status.stdout !== scratch.baseline) {
      err(`refused ${pair.key}: scratch_worktree_changed_during_dispatch\n`);
      return 1;
    }
    rows.push(row);    out(`verified ${pair.key} ${pair.model} ${pair.effort} dispatch_id=${row.dispatch_id}\n`);
  }
  const evidence = { schema: SCHEMA, policy_version: POLICY_VERSION, source_head: sourceHead, pairs: rows };
  const before = validateEvidence(evidence, { policyVersion: POLICY_VERSION });
  if (!before.ok) {
    for (const message of before.errors) err(`release evidence: ${message}\n`);
    return 1;
  }
  const file = path.resolve(parsed.out || path.join(root, DEFAULT_OUT));
  writeEvidence(file, evidence);
  const after = validateEvidence(JSON.parse(fs.readFileSync(file, 'utf8')), { policyVersion: POLICY_VERSION });
  if (!after.ok) {
    for (const message of after.errors) err(`release evidence: ${message}\n`);
    err(`release evidence: ${file} was written but does not validate; do not commit it\n`);
    return 1;
  }
  out(`wrote ${file}\n`);
  out('release evidence ok\n');
  return 0;
}

async function run(argv, io = {}) {
  const out = io.stdout || ((text) => process.stdout.write(text));
  const err = io.stderr || ((text) => process.stderr.write(text));
  const parsed = parseArguments(argv);
  if (parsed.error) {
    err(`${USAGE}\n`);
    return 2;
  }
  if (parsed.mode === 'validate') return validateFile(parsed.file, out, err);
  return live(parsed, io, out, err);
}

if (require.main === module) {
  run(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`claude-pair-receipts: ${error && error.message ? error.message : error}\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = Object.freeze({ SCHEMA, REQUIRED_KEYS, pairs, validateEvidence, run });
