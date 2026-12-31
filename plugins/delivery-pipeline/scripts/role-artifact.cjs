#!/usr/bin/env node
'use strict';

// Executor results cross two trust boundaries: the runtime receipt is owned by
// dispatch-boundary, while the worktree files are agent-owned.  This module is
// deliberately small and dependency-free so the trusted host and the direct
// delivery consumer use exactly the same checks.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { acquire, sleepSync, DEFAULT_TTL_MS } = require('./lock.cjs');
const { execFileSync } = require('node:child_process');
const {
  boundaryError,
  isDurableRecorder,
} = require('./dispatch-boundary.cjs');
const prHygiene = require('./pr-hygiene.cjs');
const {
  MANIFEST_NAME, PR_BODY_NAME, EVIDENCE_NAME, REPAIR_EVIDENCE_NAME,
  DRIFT_EVIDENCE_NAME, ARCH_REVIEW_EVIDENCE_NAME, SENTINEL_EVIDENCE_NAME,
  ARTIFACT_ARCHIVE_DIR, CODE_REVIEW_EVIDENCE_NAME,
} = require('./conveyor-scratch.cjs');

const ROLE_ARTIFACT_SCHEMA = 'shipyard.role-artifact.v1';
const ENVELOPE_SCHEMA = 'shipyard.executor-result.v1';
const ENVELOPE_VERSION = 1;
const SUMMARY_MAX_CHARS = 500;
const ENVELOPE_MAX_BYTES = 8192;
const EVIDENCE_RANGE_MAX_CHARS = 4096;
const FINDINGS_NAME = 'findings.json';
const REPAIR_ENVELOPE_SCHEMA = 'shipyard.repair-result.v1';
const DRIFT_ENVELOPE_SCHEMA = 'shipyard.drift-result.v1';
const JUDGMENT_ENVELOPE_SCHEMA = 'shipyard.judgment-result.v1';
const REPAIR_ROLES = new Set(['ci-fix', 'review-fix']);
const JUDGMENT_ROLES = new Set(['arch-review', 'pr-sentinel', 'integrator', 'code-review']);
const JUDGMENT_EVIDENCE_NAMES = Object.freeze({
  'arch-review': ARCH_REVIEW_EVIDENCE_NAME,
  'code-review': CODE_REVIEW_EVIDENCE_NAME,
  'pr-sentinel': SENTINEL_EVIDENCE_NAME,
  integrator: 'INTEGRATION.md',
});
const SENTINEL_PERFORMED_STATUSES = new Set(['complete', 'handed-back']);
const SENTINEL_REFUSED_STATUSES = new Set(['refused']);
const NORMALIZED_UNKNOWN_ARCH_FINDINGS = new WeakSet();
const AUTHENTICATED_CODE_REVIEW_MEMBERSHIP = new WeakMap();

function fail(code, message, details = {}) {
  throw boundaryError(code, message, details);
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || /[\s\u0000-\u001f\u007f]/.test(value)) {
    fail('INVALID_ARTIFACT', `${label} must be a non-empty, whitespace-free string`, { label });
  }
  return value;
}

// Paths may legitimately contain spaces. Identity fields use `nonEmpty` because
// whitespace there is ambiguous; filesystem paths only reject control bytes and
// empty values so a worktree such as `/tmp/my project` remains valid.
function pathText(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('INVALID_ARTIFACT', `${label} must be a non-empty path`, { label });
  }
  return value;
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

function capSummary(value) {
  const summary = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  const chars = Array.from(summary);
  if (chars.length <= SUMMARY_MAX_CHARS) return summary;
  return chars.slice(0, SUMMARY_MAX_CHARS - 3).join('') + '...';
}

function ioFor(input) {
  const provided = object(input.io) ? input.io : {};
  return {
    fs: provided.fs || fs,
    execFileSync: provided.execFileSync || execFileSync,
  };
}

function safeRealpath(fsApi, value, label) {
  pathText(value, label);
  try {
    return (fsApi.realpathSync.native || fsApi.realpathSync)(value);
  } catch (error) {
    fail('ARTIFACT_PATH', `${label} could not be resolved: ${error.message}`, { path: value });
  }
}

function sameStat(before, after) {
  if (!before || !after) return false;
  const field = (stat, name) => stat[name] === undefined ? null : String(stat[name]);
  return ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']
    .every((name) => field(before, name) === field(after, name));
}

function readImmutableFile(fsApi, file, label, maximum, expectedBytes) {
  let before;
  try {
    before = fsApi.lstatSync(file);
  } catch (error) {
    fail('MISSING_ARTIFACT', `${label} is missing: ${error.message}`, { path: file });
  }
  if (before.isSymbolicLink()) fail('ARTIFACT_PATH_ESCAPE', `${label} may not be a symlink`, { path: file });
  if (!before.isFile()) fail('INVALID_ARTIFACT', `${label} must be a regular file`, { path: file });
  if (maximum !== undefined) {
    if (before.size > maximum) fail('INVALID_ARTIFACT', label + ' exceeds its authenticated complete-byte bound');
    if (expectedBytes !== undefined && before.size !== expectedBytes)
      fail('ARTIFACT_MUTATED', label + ' changed from its authenticated complete-byte count');
    if (fsApi.realpathSync(file) !== file) fail('ARTIFACT_PATH_ESCAPE', label + ' contains a symlink');
    const fd = fsApi.openSync(file, fsApi.constants.O_RDONLY | fsApi.constants.O_NOFOLLOW);
    try {
      if (!sameStat(before, fsApi.fstatSync(fd))) fail('ARTIFACT_MUTATED', label + ' changed before bounded reading');
      const bytes = Buffer.alloc(before.size); let offset = 0;
      while (offset < bytes.length) {
        const count = fsApi.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) fail('ARTIFACT_MUTATED', label + ' ended before its bounded complete bytes');
        offset += count;
      }
      if (fsApi.readSync(fd, Buffer.alloc(1), 0, 1, offset)
          || !sameStat(before, fsApi.fstatSync(fd)) || !sameStat(before, fsApi.lstatSync(file))
          || fsApi.realpathSync(file) !== file)
        fail('ARTIFACT_MUTATED', label + ' changed during bounded reading');
      return bytes;
    } finally { fsApi.closeSync(fd); }
  }
  let value;
  try {
    value = fsApi.readFileSync(file);
  } catch (error) {
    fail('MISSING_ARTIFACT', `${label} could not be read: ${error.message}`, { path: file });
  }
  let after;
  try {
    after = fsApi.lstatSync(file);
  } catch (error) {
    fail('ARTIFACT_MUTATED', `${label} disappeared while it was being verified`, { path: file, cause: error.message });
  }
  if (!sameStat(before, after)) {
    fail('ARTIFACT_MUTATED', `${label} changed while it was being verified`, { path: file });
  }
  return Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(String(value), 'utf8');
}

function contained(worktree, candidate, label) {
  const relative = path.relative(worktree, candidate);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('ARTIFACT_PATH_ESCAPE', `${label} is outside the worktree`, { path: candidate, worktree });
  }
  return relative;
}

function fixedPath(worktree, name, label) {
  const candidate = path.resolve(worktree, name);
  contained(worktree, candidate, label);
  return candidate;
}

function git(input, worktree, args, label) {
  const { execFileSync: run } = ioFor(input);
  try {
    const result = run('git', ['-C', worktree, ...args], { encoding: 'utf8' });
    const output = Buffer.isBuffer(result) ? result.toString('utf8') : String(result);
    if (!output.trim()) fail('GIT_IDENTITY', `${label} returned no value`);
    return output.trim();
  } catch (error) {
    if (error && error.name === 'DispatchBoundaryError') throw error;
    fail('GIT_IDENTITY', `${label} could not be determined: ${error.message}`, { args });
  }
}

function gitCommitIfPresent(input, worktree, ref) {
  const { execFileSync: run } = ioFor(input);
  try {
    const result = run('git', ['-C', worktree, 'rev-parse', '--verify', '-q', `${ref}^{commit}`], { encoding: 'utf8' });
    const output = Buffer.isBuffer(result) ? result.toString('utf8') : String(result);
    return output.trim() || null;
  } catch (_) {
    return null;
  }
}

// Delivery state stores the human-readable base branch. The live identity
// must use origin's edition whenever the worktree has it, because a bare local
// branch can lag after a parent squash-merges. Explicit remote/local refs and
// object ids retain their caller-selected meaning; legacy bare names gain the
// same origin preference as base-merge and scope-gate.
function liveBaseRef(input, worktree) {
  const requested = nonEmpty(input.base || input.baseRef, 'base revision');
  const candidates = [];
  if (requested.startsWith('refs/') || requested.startsWith('origin/')
      || /^[a-f0-9]{40}$/i.test(requested)) {
    candidates.push(requested);
  } else {
    candidates.push(`origin/${requested}`, requested);
  }
  for (const candidate of candidates) {
    if (gitCommitIfPresent(input, worktree, candidate)) return candidate;
  }
  return requested;
}

function gitIdentity(input, worktree) {
  const root = safeRealpath(ioFor(input).fs, git(input, worktree, ['rev-parse', '--show-toplevel'], 'repository root'), 'repository root');
  const commonValue = git(input, worktree, ['rev-parse', '--git-common-dir'], 'repository identity');
  const common = safeRealpath(
    ioFor(input).fs,
    path.isAbsolute(commonValue) ? commonValue : path.resolve(root, commonValue),
    'repository identity',
  );
  const head = git(input, worktree, ['rev-parse', '--verify', 'HEAD^{commit}'], 'committed HEAD');
  const headTree = git(input, worktree, ['rev-parse', '--verify', 'HEAD^{tree}'], 'committed HEAD tree');
  const base = liveBaseRef(input, worktree);
  // @contract: only historical reads tolerate a deleted base ref; they bind the sealed base identity instead.
  const unresolved = input.historical === true && !gitCommitIfPresent(input, worktree, base);
  const baseCommit = unresolved ? null : git(input, worktree, ['rev-parse', '--verify', `${base}^{commit}`], 'base revision');
  const baseTree = unresolved ? null : git(input, worktree, ['rev-parse', '--verify', `${baseCommit}^{tree}`], 'base tree');
  const worktreeRealpath = safeRealpath(ioFor(input).fs, worktree, 'worktree');
  const identity = {
    repository: { root, identity: common },
    worktree: worktreeRealpath,
    head,
    head_tree: headTree,
    base,
    base_commit: baseCommit,
    base_tree: baseTree,
    ...(unresolved ? { base_unresolved: true } : {}),
  };
  if (JUDGMENT_ROLES.has(input.role) && !unresolved) {
    const mergeBase = git(input, worktree, ['merge-base', base, 'HEAD'], 'reviewed merge base');
    const mergeBaseTree = git(input, worktree, ['rev-parse', '--verify', `${mergeBase}^{tree}`], 'reviewed merge-base tree');
    identity.merge_base = sha(mergeBase, 'reviewed merge base');
    identity.merge_base_tree = sha(mergeBaseTree, 'reviewed merge-base tree');
  }
  return identity;
}

function readonlyOriginalRecorder(store) {
  const root = path.resolve(store);
  const keyName = `.shipyard-dispatch-authority-${digest(root)}.key`;
  const canonical = require('./model-policy-internal.cjs').stableStringify;
  return Object.freeze({
    storeDir: root,
    getVerifiedRecord(dispatchId) {
      if (!fs.existsSync(root)) return null;
      const directory = fs.lstatSync(root);
      if (!directory.isDirectory() || directory.isSymbolicLink())
        fail('RECORD_FAILED', 'original durable dispatch store must be a physical directory');
      const physicalRoot = fs.realpathSync(root);
      const keyFile = path.join(fs.realpathSync(path.dirname(root)), keyName);
      const keyStat = fs.lstatSync(keyFile);
      if (!keyStat.isFile() || keyStat.isSymbolicLink() || (keyStat.mode & 0o077) !== 0)
        fail('RECORD_FAILED', 'original durable dispatch authority key is invalid or too broadly accessible');
      const key = readImmutableFile(fs, keyFile, 'original durable dispatch authority key', 32, 32);
      const file = path.join(physicalRoot, `record-${digest(dispatchId)}.json`);
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(readImmutableFile(fs, file, 'original durable dispatch record', 16 * 1024 * 1024));
      const retainedKey = readImmutableFile(fs, keyFile, 'original durable dispatch authority key', 32, 32);
      if (!sameStat(keyStat, fs.lstatSync(keyFile)) || !key.equals(retainedKey)
          || !sameStat(directory, fs.lstatSync(root)) || fs.realpathSync(root) !== physicalRoot)
        fail('RECORD_FAILED', 'original durable dispatch authority changed during authentication');
      if (!object(raw) || raw.format !== 'adr-014.durable-boundary.v1'
          || !object(raw.payload) || !object(raw.integrity)
          || raw.integrity.algorithm !== 'hmac-sha256'
          || typeof raw.integrity.mac !== 'string' || !/^[a-f0-9]{64}$/.test(raw.integrity.mac)) return null;
      const expected = crypto.createHmac('sha256', key).update(canonical(raw.payload)).digest();
      return crypto.timingSafeEqual(expected, Buffer.from(raw.integrity.mac, 'hex')) ? raw.payload : null;
    },
  });
}

function recorderFor(input) {
  if (isDurableRecorder(input.recorder)) return input.recorder;
  if (typeof input.boundaryStore === 'string' && input.boundaryStore.trim()) {
    return readonlyOriginalRecorder(input.boundaryStore);
  }
  fail('RECORD_UNAVAILABLE', 'trusted artifact validation requires the durable dispatch recorder');
}

function dispatchIdFor(input) {
  return nonEmpty(input.dispatchId || input.dispatch_id, 'dispatch id');
}

function trustedRecord(input) {
  const recorder = recorderFor(input);
  const dispatchId = dispatchIdFor(input);
  let record;
  try {
    record = recorder.getVerifiedRecord(dispatchId);
  } catch (error) {
    fail('RECORD_FAILED', `durable dispatch record could not be authenticated: ${error.message}`, { dispatch_id: dispatchId });
  }
  if (!object(record) || !object(record.receipt)) {
    fail('MISSING_RECEIPT', 'dispatch has no authenticated finalized receipt', { dispatch_id: dispatchId });
  }
  if (record.dispatch_id !== dispatchId || record.receipt.dispatch_id !== dispatchId) {
    fail('NONCOMPLIANT_RECEIPT', 'authenticated receipt identity does not match the dispatch', { dispatch_id: dispatchId });
  }
  const proof = record.receipt.compliance_proof;
  const resolution = object(record.resolution) ? record.resolution : {};
  if (!object(proof)
      || proof.dispatch_id !== dispatchId
      || proof.launch_id !== record.receipt.launch_id
      || proof.policy_hash !== record.receipt.policy_hash
      || (resolution.dispatch_id !== undefined && resolution.dispatch_id !== dispatchId)
      || (resolution.role !== undefined && resolution.role !== record.receipt.role)
      || (resolution.policy_hash !== undefined && resolution.policy_hash !== record.receipt.policy_hash)) {
    fail('NONCOMPLIANT_RECEIPT', 'authenticated receipt proof and dispatch resolution are inconsistent', { dispatch_id: dispatchId });
  }
  if (record.receipt.compliance !== 'verified'
      || !object(record.receipt.compliance_proof)
      || record.receipt.compliance_proof.boundary !== 'adr-014.dispatch-boundary') {
    fail('NONCOMPLIANT_RECEIPT', 'dispatch receipt is not a finalized ADR-014 boundary receipt', { dispatch_id: dispatchId });
  }
  nonEmpty(record.receipt.runtime, 'receipt runtime');
  nonEmpty(record.receipt.role, 'receipt role');
  nonEmpty(record.receipt.launch_id, 'receipt launch id');
  nonEmpty(record.receipt.policy_hash, 'receipt policy hash');
  return { recorder, dispatchId, record, receipt: record.receipt };
}

function assertAgentReceiptIsNotForged(result, trusted) {
  if (!object(result)) fail('INVALID_RESULT', 'executor result must be an object');
  for (const field of [
    'receipt', 'application_receipt', 'applicationReceipt',
    'applicationEvidence', 'application_evidence',
  ]) {
    if (result[field] === undefined) continue;
    if (!object(result[field]) || stable(result[field]) !== stable(trusted.receipt)) {
      fail('FORGED_RECEIPT', 'executor result supplied a receipt that differs from the authenticated boundary receipt', {
        dispatch_id: trusted.dispatchId,
        field,
      });
    }
  }
}

function trustedMetadata(input, trusted, identity) {
  const resolution = object(trusted.record.resolution) ? trusted.record.resolution : {};
  if (trusted.receipt.role && resolution.role && trusted.receipt.role !== resolution.role) {
    fail('NONCOMPLIANT_RECEIPT', 'authenticated receipt and resolution roles differ');
  }
  const trustedRole = trusted.receipt.role || resolution.role;
  const suppliedRole = input.role === undefined ? trustedRole : nonEmpty(input.role, 'role');
  if (suppliedRole !== trustedRole) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'artifact role does not match the authenticated dispatch', {
      expected_role: trustedRole,
      actual_role: suppliedRole,
    });
  }
  const trustedTicket = trusted.record.ticket || (object(trusted.record.trace) && trusted.record.trace.ticket);
  if (typeof trustedTicket !== 'string' || trustedTicket.trim() === '') {
    fail('NONCOMPLIANT_RECEIPT', 'authenticated dispatch record has no ticket identity');
  }
  if (input.ticket !== undefined && input.ticket !== trustedTicket) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'artifact ticket does not match the authenticated dispatch', {
      expected_ticket: trustedTicket,
      actual_ticket: input.ticket,
    });
  }
  const policyHash = trusted.receipt.policy_hash || resolution.policy_hash;
  if (typeof policyHash !== 'string' || policyHash.trim() === '') {
    fail('NONCOMPLIANT_RECEIPT', 'authenticated dispatch record has no policy hash');
  }
  return {
    role: suppliedRole,
    ticket: trustedTicket,
    policy_hash: policyHash,
    launch_id: trusted.receipt.launch_id,
    runtime: trusted.receipt.runtime,
    identity,
  };
}

function requireCommittedRevision(metadata) {
  if (metadata.role === 'executor' && metadata.identity.head === metadata.identity.base_commit) {
    fail('NO_COMMITTED_REVISION', 'executor artifact cannot be accepted when HEAD has no commit beyond the authenticated base', {
      head: metadata.identity.head,
      base: metadata.identity.base_commit,
    });
  }
}

function verifyResult(result, metadata) {
  assertAgentReceiptIsNotForged(result, metadata.trusted);
  const status = result.status;
  if (status !== 'committed' && status !== 'blocked') {
    fail('INVALID_RESULT', 'executor result status must be committed or blocked', { status });
  }
  if (result.id !== metadata.ticket) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'executor result id does not match the authenticated ticket', {
      expected_ticket: metadata.ticket,
      actual_id: result.id,
    });
  }
  const blockingCount = result.blocking_count === undefined
    ? status === 'blocked' ? 1 : 0
    : result.blocking_count;
  if (!Number.isInteger(blockingCount) || blockingCount < 0) {
    fail('INVALID_RESULT', 'blocking_count must be a non-negative integer');
  }
  let actionableDelta = null;
  let actionableOverflow = false;
  if (result.actionable_delta !== undefined) {
    try {
      const serialized = JSON.stringify(result.actionable_delta);
      if (bytes(serialized) > ENVELOPE_MAX_BYTES) {
        actionableOverflow = true;
      } else {
        actionableDelta = JSON.parse(serialized);
      }
    } catch (error) {
      fail('INVALID_RESULT', `actionable_delta must be JSON-serializable: ${error.message}`);
    }
  }
  return {
    outcome: status,
    summary: capSummary(result.summary),
    actionable_delta: actionableDelta,
    actionable_overflow: actionableOverflow,
    blocking_count: blockingCount,
  };
}

function fileReference(relativePath, content) {
  const sha256 = digest(content);
  return {
    path: relativePath,
    bytes: content.length,
    content_bytes: content.length,
    sha256,
    digest: sha256,
  };
}

function assertTicketMarker(content, ticket) {
  const firstLine = content.toString('utf8').split(/\r?\n/, 1)[0];
  if (firstLine !== `Ticket: ${ticket}`) {
    fail('PR_BODY_MARKER', 'PR body must begin with the authenticated ticket marker', {
      expected: `Ticket: ${ticket}`,
      actual: firstLine,
    });
  }
}

// @security: hygiene comes from the committed base (prHygiene.applies), never worktree files.
function assertPrBody(content, ticket, hygiene) {
  if (!hygiene) {
    assertTicketMarker(content, ticket);
    return;
  }
  const body = content.toString('utf8');
  if (body.trim() === '') {
    fail('PR_BODY_LEAK', 'PR body must be a non-empty neutral body in a target project', { ticket });
  }
  const violations = prHygiene.check({ body }).violations.filter((violation) => violation.field === 'body');
  if (violations.length) {
    fail('PR_BODY_LEAK', 'PR body must not contain internal identifiers in a target project: '
      + violations.map((violation) => `${violation.rule} "${violation.excerpt}"`).join(', '), { violations });
  }
}

function envelopeFor(metadata, resultData, files) {
  const evidenceIndex = fileReference(files.evidence.relative, files.evidence.content);
  const base = {
    schema: ENVELOPE_SCHEMA,
    version: ENVELOPE_VERSION,
    role: metadata.role,
    ticket: metadata.ticket,
    subject: metadata.ticket,
    outcome: resultData.outcome,
    actionable_delta: resultData.actionable_delta,
    summary: resultData.summary,
    blocking_count: resultData.blocking_count,
    evidence_index: evidenceIndex,
    evidence_index_ref: evidenceIndex,
  };
  let envelope = base;
  if (resultData.actionable_overflow || bytes(JSON.stringify(envelope)) > ENVELOPE_MAX_BYTES) {
    envelope = {
      ...base,
      actionable_delta: {
        type: 'reference',
        path: evidenceIndex.path,
        sha256: evidenceIndex.sha256,
        note: 'complete findings remain in the validated evidence index',
      },
      overflow: { fields: ['actionable_delta'], reference: evidenceIndex },
    };
  }
  if (bytes(JSON.stringify(envelope)) > ENVELOPE_MAX_BYTES) {
    fail('ENVELOPE_TOO_LARGE', `executor result envelope exceeds ${ENVELOPE_MAX_BYTES} UTF-8 bytes`, {
      max_bytes: ENVELOPE_MAX_BYTES,
    });
  }
  return envelope;
}

function manifestFor(metadata, trusted, envelope, files) {
  return {
    schema: ROLE_ARTIFACT_SCHEMA,
    version: 1,
    producer_dispatch: trusted.dispatchId,
    producer_dispatch_id: trusted.dispatchId,
    dispatch_id: trusted.dispatchId,
    producer_launch: trusted.receipt.launch_id,
    runtime: metadata.runtime,
    role: metadata.role,
    ticket: metadata.ticket,
    repository: metadata.identity.repository,
    repository_realpath: metadata.identity.repository.root,
    repository_identity: metadata.identity.repository.identity,
    worktree: metadata.identity.worktree,
    worktree_realpath: metadata.identity.worktree,
    head: metadata.identity.head,
    head_tree: metadata.identity.head_tree,
    base: metadata.identity.base,
    base_commit: metadata.identity.base_commit,
    base_tree: metadata.identity.base_tree,
    policy_hash: metadata.policy_hash,
    files: {
      pr_body: fileReference(files.pr_body.relative, files.pr_body.content),
      evidence: fileReference(files.evidence.relative, files.evidence.content),
    },
    envelope,
  };
}

function writeManifest(fsApi, file, manifest) {
  const frame = archivePublicationFrames.at(-1);
  const serialized = `${JSON.stringify(manifest)}\n`;
  const desired = Buffer.from(serialized, 'utf8');
  try {
    if (fsApi.existsSync(file)) {
      const stat = fsApi.lstatSync(file);
      if (stat.isSymbolicLink()) fail('ARTIFACT_PATH_ESCAPE', 'artifact manifest may not be a symlink', { path: file });
      if (!stat.isFile()) fail('INVALID_ARTIFACT', 'artifact manifest must be a regular file', { path: file });
      const existing = readImmutableFile(fsApi, file, 'artifact manifest');
      if (!existing.equals(desired)) {
        fail('ARTIFACT_WRITE', 'artifact manifest already exists with different bytes', { path: file });
      }
      return existing;
    }
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`);
    fsApi.writeFileSync(temp, desired, { flag: 'wx', mode: 0o600 });
    try {
      // A hard link publishes only when the destination is absent. `renameSync`
      // would silently replace an authenticated manifest during a duplicate seal.
      if (frame) assertArchiveLock(frame.worktree);
      fsApi.linkSync(temp, file);
      if (frame?.created) { const stat = fsApi.lstatSync(file); frame.created.push({ path: file, dev: stat.dev, ino: stat.ino }); }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      const existing = readImmutableFile(fsApi, file, 'artifact manifest');
      if (!existing.equals(desired)) {
        fail('ARTIFACT_WRITE', 'artifact manifest was published concurrently with different bytes', { path: file });
      }
      return existing;
    } finally {
      try { fsApi.unlinkSync(temp); } catch (_) { /* renamed */ }
    }
    return desired;
  } catch (error) {
    if (error && error.name === 'DispatchBoundaryError') throw error;
    fail('ARTIFACT_WRITE', `artifact manifest could not be sealed: ${error.message}`, { path: file });
  }
}

function normalizeCall(value, options) {
  if (typeof value === 'string') return { ...(object(options) ? options : {}), artifactPath: value };
  if (!object(value)) fail('INVALID_ARTIFACT', 'role-artifact input must be an object');
  return { ...value, ...(object(options) ? options : {}) };
}

function inspectExecutorOutput(value, options) {
  const input = normalizeCall(value, options);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const trusted = trustedRecord(input);
  const identity = gitIdentity(input, worktree);
  const metadata = trustedMetadata(input, trusted, identity);
  metadata.trusted = trusted;
  const data = verifyResult(input.result, metadata);
  if (data.outcome !== 'committed' || data.blocking_count !== 0)
    fail('BLOCKED_RESULT', 'executor output has unresolved blockers');
  const body = readImmutableFile(fsApi, fixedPath(worktree, PR_BODY_NAME, 'PR body'), 'PR body', ARCHIVE_MAX_BYTES);
  const evidence = readImmutableFile(fsApi, fixedPath(worktree, EVIDENCE_NAME, 'evidence'), 'evidence', ARCHIVE_MAX_BYTES);
  if (!body.length || !evidence.length) fail('MISSING_ARTIFACT', 'executor PR body and evidence must be non-empty');
  assertPrBody(body, metadata.ticket, prHygiene.applies({ root: identity.repository.root, ref: identity.base_commit }));
  return { pr_body: fileReference(PR_BODY_NAME, body), evidence: fileReference(EVIDENCE_NAME, evidence) };
}

function sealExecutor(value, options) {
  const input = normalizeCall(value, options);
  const worktree = safeRealpath(ioFor(input).fs, input.worktreePath, 'worktree');
  return withArchivePublication(worktree, () => sealExecutorUnlocked(input));
}

function sealExecutorUnlocked(value, options) {
  const input = normalizeCall(value, options);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const trusted = trustedRecord(input);
  const identity = gitIdentity(input, worktree);
  if ((input.expectedHead !== undefined && input.expectedHead !== identity.head)
      || (input.expectedTree !== undefined && input.expectedTree !== identity.head_tree))
    fail('ARTIFACT_IDENTITY_MISMATCH', 'executor artifact differs from the verified signed commit');
  const hygiene = prHygiene.applies({ root: identity.repository.root, ref: identity.base_commit });
  const metadata = trustedMetadata(input, trusted, identity);
  metadata.trusted = trusted;
  const result = input.result;
  const resultData = verifyResult(result, metadata);
  if (input.expectedFiles !== undefined && (!object(input.expectedFiles)
      || !object(input.expectedFiles.pr_body) || !object(input.expectedFiles.evidence)))
    fail('INVALID_ARTIFACT', 'executor file snapshot is malformed');
  if (resultData.outcome !== 'committed') {
    fail('BLOCKED_RESULT', 'blocked executor results cannot be sealed as publishable artifacts', { ticket: metadata.ticket });
  }
  requireCommittedRevision(metadata);
  const files = {
    pr_body: {
      relative: PR_BODY_NAME,
      content: readImmutableFile(fsApi, fixedPath(worktree, PR_BODY_NAME, 'PR body'), 'PR body',
        input.expectedFiles ? ARCHIVE_MAX_BYTES : undefined, input.expectedFiles?.pr_body?.bytes),
    },
    evidence: {
      relative: EVIDENCE_NAME,
      content: readImmutableFile(fsApi, fixedPath(worktree, EVIDENCE_NAME, 'evidence'), 'evidence',
        input.expectedFiles ? ARCHIVE_MAX_BYTES : undefined, input.expectedFiles?.evidence?.bytes),
    },
  };
  assertPrBody(files.pr_body.content, metadata.ticket, hygiene);
  if (input.expectedFiles !== undefined) {
    for (const name of ['pr_body', 'evidence']) {
      if (stable(input.expectedFiles[name]) !== stable(fileReference(files[name].relative, files[name].content)))
        fail('ARTIFACT_MUTATED', 'executor ' + name + ' differs from its pre-signing snapshot');
    }
  }
  const envelope = envelopeFor(metadata, resultData, files);
  const manifest = manifestFor(metadata, trusted, envelope, files);
  const manifestPath = fixedPath(worktree, MANIFEST_NAME, 'artifact manifest');
  const manifestBytes = writeManifest(fsApi, manifestPath, manifest);
  retainExecutorHistory(worktree, trusted, manifest, manifestBytes, files);
  const artifactDigest = digest(manifestBytes);
  return Object.freeze({
    schema: ROLE_ARTIFACT_SCHEMA,
    artifact_ref: manifestPath,
    artifact_path: manifestPath,
    artifactRef: manifestPath,
    artifact_digest: artifactDigest,
    artifactDigest,
    envelope,
    evidence_index: envelope.evidence_index,
    evidenceIndex: envelope.evidence_index,
    files: Object.freeze({
      pr_body: Object.freeze({ ...manifest.files.pr_body, path: fixedPath(worktree, PR_BODY_NAME, 'PR body') }),
      evidence: Object.freeze({ ...manifest.files.evidence, path: fixedPath(worktree, EVIDENCE_NAME, 'evidence') }),
    }),
  });
}

function expectedManifest(input, trusted, identity) {
  const metadata = trustedMetadata(input, trusted, identity);
  const manifest = input.manifest;
  if (!object(manifest)) fail('INVALID_ARTIFACT', 'artifact manifest must be an object');
  for (const [field, expected] of [
    ['schema', ROLE_ARTIFACT_SCHEMA],
    ['version', 1],
    ['producer_dispatch', trusted.dispatchId],
    ['producer_dispatch_id', trusted.dispatchId],
    ['dispatch_id', trusted.dispatchId],
    ['producer_launch', trusted.receipt.launch_id],
    ['runtime', trusted.receipt.runtime],
    ['role', metadata.role],
    ['ticket', metadata.ticket],
    ['repository_realpath', identity.repository.root],
    ['repository_identity', identity.repository.identity],
    ['worktree_realpath', identity.worktree],
    ['worktree', identity.worktree],
    ['head', identity.head],
    ['head_tree', identity.head_tree],
    ['base', identity.base],
    ['base_commit', identity.base_commit],
    ['base_tree', identity.base_tree],
    ['policy_hash', metadata.policy_hash],
  ]) {
    if (manifest[field] !== expected) {
      fail('STALE_ARTIFACT', `artifact ${field} does not match the live authenticated identity`, {
        field, expected, actual: manifest[field],
      });
    }
  }
  if (!object(manifest.repository)
      || manifest.repository.root !== identity.repository.root
      || manifest.repository.identity !== identity.repository.identity) {
    fail('STALE_ARTIFACT', 'artifact repository identity does not match the live repository');
  }
  if (!object(manifest.files)
      || !object(manifest.files.pr_body)
      || !object(manifest.files.evidence)) {
    fail('MISSING_ARTIFACT', 'artifact manifest is missing complete file references');
  }
  if (manifest.files.pr_body.path !== PR_BODY_NAME || manifest.files.evidence.path !== EVIDENCE_NAME) {
    fail('ARTIFACT_PATH_ESCAPE', 'artifact file references must use the fixed contained executor paths');
  }
  if (!object(manifest.envelope)) fail('MISSING_ARTIFACT', 'artifact manifest is missing its bounded envelope');
  const envelopeBytes = bytes(JSON.stringify(manifest.envelope));
  if (envelopeBytes > ENVELOPE_MAX_BYTES) {
    fail('ENVELOPE_TOO_LARGE', `artifact envelope exceeds ${ENVELOPE_MAX_BYTES} UTF-8 bytes`);
  }
  if (typeof manifest.envelope.summary !== 'string' || Array.from(manifest.envelope.summary).length > SUMMARY_MAX_CHARS) {
    fail('INVALID_ARTIFACT', 'artifact envelope summary exceeds the 500-character bound');
  }
  if (manifest.envelope.schema !== ENVELOPE_SCHEMA
      || manifest.envelope.version !== ENVELOPE_VERSION
      || manifest.envelope.role !== metadata.role
      || manifest.envelope.ticket !== metadata.ticket
      || manifest.envelope.subject !== metadata.ticket
      || manifest.envelope.outcome !== 'committed'
      || !Number.isInteger(manifest.envelope.blocking_count)
      || manifest.envelope.blocking_count < 0
      || !object(manifest.envelope.evidence_index)
      || !object(manifest.envelope.evidence_index_ref)) {
    fail('INVALID_ARTIFACT', 'artifact envelope does not describe a committed executor result');
  }
  if (manifest.envelope.evidence_index.path !== EVIDENCE_NAME) {
    fail('ARTIFACT_PATH_ESCAPE', 'evidence index must reference the fixed evidence file');
  }
  if (stable(manifest.envelope.evidence_index_ref) !== stable(manifest.envelope.evidence_index)) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'evidence index references disagree');
  }
  return metadata;
}

function verifyFileReference(fsApi, worktree, reference, name) {
  if (!object(reference) || reference.path !== name
      || !Number.isInteger(reference.bytes) || reference.bytes < 0
      || reference.content_bytes !== reference.bytes
      || typeof reference.sha256 !== 'string' || reference.sha256 !== reference.digest
      || !/^[a-f0-9]{64}$/.test(reference.sha256)) {
    fail('INVALID_ARTIFACT', `${name} file reference is malformed`);
  }
  const file = fixedPath(worktree, name, name);
  const content = readImmutableFile(fsApi, file, name);
  if (content.length !== reference.bytes || digest(content) !== reference.sha256) {
    fail('ARTIFACT_DIGEST_MISMATCH', `${name} content does not match its sealed digest`, { path: file });
  }
  return { path: file, relative: name, bytes: content.length, sha256: reference.sha256, content };
}

function validateExecutor(value, options) {
  const input = normalizeCall(value, options);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const trusted = trustedRecord(input);
  const manifestPath = input.artifactPath || input.artifact_path || input.artifact_ref
    || fixedPath(worktree, MANIFEST_NAME, 'artifact manifest');
  const manifestResolved = path.resolve(worktree, manifestPath);
  contained(worktree, manifestResolved, 'artifact manifest');
  const manifestBytes = readImmutableFile(fsApi, manifestResolved, 'artifact manifest');
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    fail('INVALID_ARTIFACT', `artifact manifest is not valid JSON: ${error.message}`);
  }
  const requested = input.base || input.baseRef;
  const remoteRef = 'refs/remotes/origin/' + requested;
  // @contract: A publisher's bare target may select the sealed spelling of the same origin tracking ref.
  const sealedRemote = typeof requested === 'string' && !requested.startsWith('refs/') && !requested.startsWith('origin/')
    && [remoteRef, 'origin/' + requested].includes(manifest?.base)
    && liveBaseRef(input, worktree) === 'origin/' + requested;
  const identity = gitIdentity(sealedRemote ? { ...input, base: manifest.base } : input, worktree);
  if ((sealedRemote && gitCommitIfPresent(input, worktree, remoteRef) !== identity.base_commit)
      || (input.expectedBaseCommit !== undefined && input.expectedBaseCommit !== identity.base_commit)) {
    fail('STALE_ARTIFACT', 'artifact base commit differs from the publication base');
  }
  const hygiene = prHygiene.applies({ root: identity.repository.root, ref: identity.base_commit });
  const metadata = expectedManifest({ ...input, manifest }, trusted, identity);
  requireCommittedRevision(metadata);
  if (input.artifactDigest !== undefined && input.artifact_digest !== undefined
      && input.artifactDigest !== input.artifact_digest) {
    fail('INVALID_ARTIFACT', 'conflicting artifact digest arguments');
  }
  const expectedDigest = input.artifactDigest || input.artifact_digest;
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    fail('INVALID_ARTIFACT', 'artifact digest is required to accept a validated manifest');
  }
  const actualDigest = digest(manifestBytes);
  if (expectedDigest !== actualDigest) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'artifact manifest digest does not match the validated bytes', {
      expected: expectedDigest,
      actual: actualDigest,
    });
  }
  const prBody = verifyFileReference(fsApi, worktree, manifest.files.pr_body, PR_BODY_NAME);
  const evidence = verifyFileReference(fsApi, worktree, manifest.files.evidence, EVIDENCE_NAME);
  assertPrBody(prBody.content, metadata.ticket, hygiene);
  if (manifest.envelope.evidence_index.sha256 !== evidence.sha256
      || manifest.envelope.evidence_index.bytes !== evidence.bytes) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'evidence index reference does not match the complete evidence bytes');
  }
  return Object.freeze({
    schema: ROLE_ARTIFACT_SCHEMA,
    artifact_ref: manifestResolved,
    artifact_path: manifestResolved,
    artifactRef: manifestResolved,
    artifact_digest: actualDigest,
    artifactDigest: actualDigest,
    envelope: manifest.envelope,
    manifest,
    evidence_index: manifest.envelope.evidence_index,
    evidenceIndex: manifest.envelope.evidence_index,
    files: Object.freeze({
      pr_body: Object.freeze({ ...prBody, content: prBody.content.toString('utf8') }),
      evidence: Object.freeze({ ...evidence, content: evidence.content.toString('utf8') }),
    }),
    pr_body: prBody.content.toString('utf8'),
    evidence: evidence.content.toString('utf8'),
    prBodyPath: prBody.path,
    evidencePath: evidence.path,
    role: metadata.role,
    ticket: metadata.ticket,
    head: identity.head,
    base: identity.base,
  });
}

function range(value) {
  if (!Array.isArray(value) || value.length !== 2
      || !Number.isInteger(value[0]) || !Number.isInteger(value[1])
      || value[0] < 0 || value[1] < value[0]
      || value[1] - value[0] > EVIDENCE_RANGE_MAX_CHARS) return null;
  return value;
}

function readExecutor(value, options) {
  const input = normalizeCall(value, options);
  const validated = validateExecutor(input);
  const hasRange = input.evidenceRange !== undefined || input.evidence_range !== undefined;
  const requested = range(input.evidenceRange || input.evidence_range);
  if (hasRange && !requested) {
    fail('INVALID_INPUT', `evidence range must contain two non-negative integer offsets no more than ${EVIDENCE_RANGE_MAX_CHARS} characters apart`);
  }
  if (!requested) {
    return validated;
  }
  const referenceOnlyFiles = Object.freeze({
    pr_body: Object.freeze({
      path: validated.files.pr_body.path,
      bytes: validated.files.pr_body.bytes,
      sha256: validated.files.pr_body.sha256,
    }),
    evidence: Object.freeze({
      path: validated.files.evidence.path,
      bytes: validated.files.evidence.bytes,
      sha256: validated.files.evidence.sha256,
    }),
  });
  const targeted = Object.freeze({
    schema: validated.schema,
    artifact_ref: validated.artifact_ref,
    artifact_path: validated.artifact_path,
    artifact_digest: validated.artifact_digest,
    envelope: validated.envelope,
    manifest: validated.manifest,
    evidence_index: validated.evidence_index,
    evidenceIndex: validated.evidenceIndex,
    files: referenceOnlyFiles,
    prBodyPath: validated.prBodyPath,
    evidencePath: validated.evidencePath,
    role: validated.role,
    ticket: validated.ticket,
    head: validated.head,
    base: validated.base,
    evidence_range: Object.freeze({
      start: requested[0],
      end: requested[1],
      content: Array.from(validated.evidence).slice(requested[0], requested[1]).join(''),
    }),
  });
  return targeted;
}

// Repair and drift results use the same trusted manifest as executors, but their
// producer contract is different: a fixer or judge returns a decision while its
// complete notes/findings stay in a contained, dispatch-keyed archive. Keeping
// the archive separate from the executor's two fixed files also means a later
// repair cannot overwrite the evidence that an earlier attempt is meant to
// explain.
function roleText(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || /[\u0000\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    fail('INVALID_RESULT', `${label} must be a non-empty text value`);
  }
  return value;
}

function roleNumber(value, label) {
  if (!Number.isInteger(value) || value < 1) fail('INVALID_RESULT', `${label} must be a positive integer`);
  return value;
}

function artifactRole(input, trusted) {
  const role = input.role === undefined ? trusted.receipt.role : input.role;
  if (!REPAIR_ROLES.has(role) && role !== 'drift-check' && !JUDGMENT_ROLES.has(role)) return null;
  return role;
}

function producerEvidenceName(role) {
  if (REPAIR_ROLES.has(role)) return REPAIR_EVIDENCE_NAME;
  if (role === 'drift-check') return DRIFT_EVIDENCE_NAME;
  fail('INVALID_ARTIFACT', `no producer evidence path is registered for ${role}`);
}

// Clear the fixed role-owned scratch file before a new dispatch. Without this
// rotation, a producer that dies before writing could seal an earlier attempt's
// evidence under the new authenticated receipt.
const ARCHIVE_MAX_BYTES = 4 * 1024 * 1024;

function readPinnedArchiveFile(worktree, pin, label) {
  if (!object(pin) || !Number.isSafeInteger(pin.bytes) || pin.bytes < 0
      || pin.bytes > ARCHIVE_MAX_BYTES || !/^[a-f0-9]{64}$/.test(pin.sha256 || ''))
    fail('ARCHIVE_AUTHORITY_INVALID', 'historical archive pin exceeds its complete-byte bound');
  const absolute = fixedPath(worktree, pin.path, label), stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== pin.bytes || fs.realpathSync(absolute) !== absolute)
    fail('ARCHIVE_AUTHORITY_INVALID', label + ' size or physical path changed from authenticated pin');
  const fd = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const same = current => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(field => current[field] === stat[field]);
  try {
    if (!same(fs.fstatSync(fd))) fail('ARCHIVE_AUTHORITY_INVALID', label + ' changed before bounded reading');
    const content = Buffer.alloc(pin.bytes);
    let offset = 0;
    while (offset < content.length) {
      const count = fs.readSync(fd, content, offset, content.length - offset, offset);
      if (!count) fail('ARCHIVE_AUTHORITY_INVALID', label + ' ended before its complete authenticated bytes');
      offset += count;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0
        || !same(fs.fstatSync(fd)) || !same(fs.lstatSync(absolute))
        || fs.realpathSync(absolute) !== absolute || digest(content) !== pin.sha256)
      fail('ARCHIVE_AUTHORITY_INVALID', label + ' changed during bounded reading');
    return content;
  } finally { fs.closeSync(fd); }
}

function assertArchivePin(worktree, pin) {
  readPinnedArchiveFile(worktree, pin, 'authenticated archive');
  return true;
}

function archiveAuthorityNamespace(create = false) {
  const root = fs.realpathSync(require('node:os').homedir());
  const directory = path.join(root, '.local/state/shipyard/role-artifact-authority');
  let current = root;
  for (const part of ['.local', 'state', 'shipyard', 'role-artifact-authority']) {
    current = path.join(current, part);
    let ancestor;
    try { ancestor = fs.lstatSync(current); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return directory;
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      break;
    }
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink() || fs.realpathSync(current) !== current)
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority namespace contains symlinks or invalid ancestors');
  }
  const stat = fs.lstatSync(directory);
  if (fs.realpathSync(directory) !== directory || stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority namespace is not private or contains symlinks');
  return directory;
}

function archiveAuthorityDirectory(worktree, create = false) {
  return path.join(archiveAuthorityNamespace(create), digest(fs.realpathSync(worktree)));
}

function authorityFile(file, maximum = 4 * 1024 * 1024) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum || (stat.mode & 0o077))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority must be a private bounded regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size !== stat.size || !sameStat(before, stat))
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority changed before bounded reading');
    const content = Buffer.alloc(stat.size); let offset = 0;
    while (offset < content.length) {
      const count = fs.readSync(fd, content, offset, content.length - offset, offset);
      if (!count) fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority ended before complete bounded bytes');
      offset += count;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset))
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority grew beyond its bounded bytes');
    const after = fs.fstatSync(fd);
    const physical = fs.lstatSync(file);
    if ([before, after, physical].some(current => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']
      .some(field => current[field] !== stat[field])) || content.length !== stat.size)
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority changed while reading');
    return content;
  } finally { fs.closeSync(fd); }
}

const AUTHORITY_READ_ATTEMPTS = 5;
const AUTHORITY_READ_RETRY_MS = 10;
const AUTHORITY_TRANSIENT_CHANGE = /^archive authority changed (before bounded reading|while reading)$/;

function stableAuthorityFile(file, maximum) {
  for (let attempt = 1; ; attempt++) {
    try { return authorityFile(file, maximum); }
    catch (error) {
      if (error.code !== 'ARCHIVE_AUTHORITY_INVALID' || !AUTHORITY_TRANSIENT_CHANGE.test(error.message)
          || attempt >= AUTHORITY_READ_ATTEMPTS) throw error;
      sleepSync(AUTHORITY_READ_RETRY_MS);
    }
  }
}

function publishAuthorityKey(directory, keyFile) {
  const temporary = path.join(directory, 'hmac.key.' + process.pid + '.' + crypto.randomUUID() + '.tmp');
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, crypto.randomBytes(32)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(temporary, keyFile); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { try { fs.unlinkSync(temporary); } catch {} }
}

const PROTECTED_RECORDS_NEED_KEY = 'existing protected records require their original authority key';
// @invariant: protected records without their authority key are never re-keyed, by a launch or by a preflight.
function protectedRecordsWithoutKey(directory) {
  if (fs.existsSync(path.join(directory, 'hmac.key'))) return false;
  let names;
  try { names = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  return names.some(name => name === 'catalogue.json' || name.startsWith('planning-containment-') || name.startsWith('review-') || name.startsWith('integration-'));
}

function authorityState(worktree, create = false, requireCatalogue = true, readCatalogue = true) {
  const directory = archiveAuthorityDirectory(worktree, create);
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(directory) !== directory || !fs.lstatSync(directory).isDirectory()
      || (fs.lstatSync(directory).mode & 0o077))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority directory is not private or contains symlinks');
  const keyFile = path.join(directory, 'hmac.key');
  if (create && !fs.existsSync(keyFile)) {
    if (protectedRecordsWithoutKey(directory)) fail('ARCHIVE_AUTHORITY_INVALID', PROTECTED_RECORDS_NEED_KEY);
    publishAuthorityKey(directory, keyFile);
  }
  const key = stableAuthorityFile(keyFile, 32);
  if (key.length !== 32) fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority key is malformed');
  const file = path.join(directory, 'catalogue.json');
  let payload = { schema: 'shipyard.role-archive-catalogue.v1', worktree, records: {} };
  if (readCatalogue && fs.existsSync(file)) {
    let envelope;
    try { envelope = JSON.parse(stableAuthorityFile(file)); }
    catch (error) {
      if (error instanceof SyntaxError) fail('ARCHIVE_AUTHORITY_INVALID', 'archive catalogue is not valid JSON');
      throw error;
    }
    if (!object(envelope) || !object(envelope.payload))
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive catalogue is not an authenticated envelope');
    const mac = crypto.createHmac('sha256', key).update(stable(envelope.payload)).digest('hex');
    if (!object(envelope.payload) || !/^[a-f0-9]{64}$/.test(envelope.mac || '')
        || !crypto.timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(envelope.mac, 'hex')))
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive catalogue authentication failed');
    payload = envelope.payload;
  } else if (!create && requireCatalogue && readCatalogue) fail('ARCHIVE_AUTHORITY_REQUIRED', 'archive catalogue is missing; rerun the review to seal a fresh archive');
  if (payload.schema !== 'shipyard.role-archive-catalogue.v1' || payload.worktree !== worktree || !object(payload.records))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive catalogue identity is invalid');
  return { directory, file, key, payload };
}

function planningContainmentIdentity(worktree, binding) {
  const root = fs.realpathSync(worktree);
  if (!object(binding) || !object(binding.launch) || !object(binding.launch.scope)
      || (typeof binding.launch.scope.worktree !== 'string' || fs.realpathSync(binding.launch.scope.worktree) !== root)
      || typeof binding.launch.dispatch_id !== 'string' || !binding.launch.dispatch_id.trim()
      || typeof binding.launch.gsd_role !== 'string' || !binding.launch.gsd_role.trim()
      || typeof binding.launch.scope.run_id !== 'string' || !binding.launch.scope.run_id.trim()
      || typeof binding.launch.scope.ticket !== 'string' || !binding.launch.scope.ticket.trim()
      || !Number.isSafeInteger(binding.launch.scope.phase) || binding.launch.scope.phase < 1
      || !/^[a-f0-9]{40,64}$/.test(binding.source_revision || '')
      || !/^[a-f0-9]{64}$/.test(binding.launch.request_sha256 || '')
      || !/^[a-f0-9]{64}$/.test(binding.launch.policy_hash || '')
      || !object(binding.launch.agent) || !/^[a-f0-9]{64}$/.test(binding.launch.agent.sha256 || '')
      || typeof binding.writer_lease_file !== 'string' || !path.isAbsolute(binding.writer_lease_file)
      || !Number.isSafeInteger(binding.lease_epoch) || binding.lease_epoch < 0
      || !/^[a-f0-9]{64}$/.test(binding.lease_identity_sha256 || '')
      || !/^[a-f0-9]{64}$/.test(binding.tree_snapshot_sha256 || ''))
    fail('CONTAINMENT_AUTHORITY_INVALID', 'complete original launch, scope, source, policy and lease binding is required');
  const launch = binding.launch;
  if (launch.scope.runtime !== 'codex' || launch.scope.provider !== 'openai'
      || !['gsd-planner', 'gsd-plan-checker', 'gsd-phase-researcher'].includes(launch.gsd_role)
      || launch.role !== (launch.gsd_role === 'gsd-phase-researcher' ? 'research' : 'decomposition')
      || [launch.model, launch.effort, launch.policy_version, launch.rung, launch.agent.file]
        .some(value => typeof value !== 'string' || !value.trim() || value.length > 8192)
      || !/^[a-f0-9]{64}$/.test(launch.agent.instructions_sha256 || '')
      || (launch.generated_agent !== undefined && (!object(launch.generated_agent)
        || typeof launch.generated_agent.file !== 'string' || !launch.generated_agent.file.trim()
        || !/^[a-f0-9]{64}$/.test(launch.generated_agent.sha256 || '')))
      || typeof binding.launched_at !== 'string' || !Number.isFinite(Date.parse(binding.launched_at))
      || !object(binding.reservation) || binding.reservation.dispatch_id !== launch.dispatch_id
      || typeof binding.reservation.reserved_at !== 'string' || !binding.reservation.reserved_at.trim()
      || Buffer.byteLength(stable(binding)) > 1024 * 1024)
    fail('CONTAINMENT_AUTHORITY_INVALID', 'original selection, launch and reservation binding is incomplete');
  const common = git({}, root, ['rev-parse', '--git-common-dir'], 'containment common directory');
  return { worktree: root,
    repository: fs.realpathSync(git({}, root, ['rev-parse', '--show-toplevel'], 'containment repository')),
    common_directory: fs.realpathSync(path.resolve(root, common)), binding };
}

function validatePlanningContainmentSnapshot(snapshot, identity) {
  if (!object(snapshot) || snapshot.schema !== 'shipyard.planning-containment-snapshot.v1'
      || snapshot.root !== identity.worktree || snapshot.head !== identity.binding.source_revision
      || !/^[a-f0-9]{40,64}$/.test(snapshot.head || '') || !/^[a-f0-9]{64}$/.test(snapshot.index || '')
      || Buffer.byteLength(stable(snapshot)) > 4 * 1024 * 1024)
    fail('CONTAINMENT_AUTHORITY_INVALID', 'complete original containment snapshot is required');
  for (const kind of ['sources', 'status']) {
    const entries = snapshot[kind];
    if (!Array.isArray(entries) || entries.length > 100000)
      fail('CONTAINMENT_AUTHORITY_INVALID', 'containment map exceeds its bound');
    let previous = null;
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
          || !entry[0] || entry[0].length > 8192 || /[\\\0]/.test(entry[0])
          || path.isAbsolute(entry[0]) || entry[0].replace(/\/$/, '').split('/').some(part => !part || part === '.' || part === '..')
          || (previous !== null && previous >= entry[0]))
        fail('CONTAINMENT_AUTHORITY_INVALID', 'containment paths must be unique sorted bounded relative entries');
      const value = entry[1];
      if (kind === 'status' ? typeof value !== 'string' || !/^[ MADRC?!T]{2}$/.test(value)
        : value !== null && (typeof value !== 'string' || value.length > 16384
          || !/^\d+:(?:[a-f0-9]{64}|directory-sha256:[a-f0-9]{64}|symlink:[\s\S]*)$/.test(value)))
        fail('CONTAINMENT_AUTHORITY_INVALID', 'containment source identity or status is malformed');
      previous = entry[0];
    }
  }
  const sources = new Set(snapshot.sources.map(entry => entry[0]));
  if (snapshot.status.some(entry => !sources.has(entry[0])))
    fail('CONTAINMENT_AUTHORITY_INVALID', 'containment status lacks its original source entry');
  return snapshot;
}

function registerPlanningContainmentBaseline({ worktree, binding, snapshot } = {}) {
  const identity = planningContainmentIdentity(worktree, binding);
  validatePlanningContainmentSnapshot(snapshot, identity);
  const reference = 'planning-containment-' + digest(stable(identity)) + '.json';
  const payload = { schema: 'shipyard.planning-containment.v1', identity, snapshot };
  const state = authorityState(identity.worktree, true, false, false);
  const keyFd = fs.openSync(path.join(state.directory, 'hmac.key'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(keyFd); } finally { fs.closeSync(keyFd); }
  const serialized = Buffer.from(stable({ payload,
    mac: crypto.createHmac('sha256', state.key).update(stable(payload)).digest('hex') }) + '\n');
  if (serialized.length > 4 * 1024 * 1024)
    fail('CONTAINMENT_AUTHORITY_INVALID', 'protected containment envelope exceeds its byte bound');
  const file = path.join(state.directory, reference);
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(temporary, file); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!authorityFile(file).equals(serialized))
        fail('CONTAINMENT_AUTHORITY_INVALID', 'original containment baseline is immutable');
    }
    const directoryFd = fs.openSync(state.directory, fs.constants.O_RDONLY);
    try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
  } finally { try { fs.unlinkSync(temporary); } catch {} }
  return Object.freeze({ reference, sha256: digest(stable(payload)) });
}

function readPlanningContainmentBaseline({ worktree, binding, reference } = {}) {
  if (!object(reference) || !/^planning-containment-[a-f0-9]{64}\.json$/.test(reference.reference || '')
      || !/^[a-f0-9]{64}$/.test(reference.sha256 || ''))
    fail('CONTAINMENT_AUTHORITY_REQUIRED', 'authenticated original prelaunch containment reference is required');
  const identity = planningContainmentIdentity(worktree, binding);
  if (reference.reference !== 'planning-containment-' + digest(stable(identity)) + '.json')
    fail('CONTAINMENT_AUTHORITY_INVALID', 'containment reference does not identify the original launch binding');
  const state = authorityState(identity.worktree, false, false, false);
  const file = path.join(state.directory, reference.reference);
  if (!fs.existsSync(file)) fail('CONTAINMENT_AUTHORITY_REQUIRED', 'original protected containment baseline is missing');
  const bytes = authorityFile(file);
  let envelope;
  try { envelope = JSON.parse(bytes); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    fail('CONTAINMENT_AUTHORITY_INVALID', 'original containment envelope is malformed JSON');
  }
  if (!object(envelope) || !object(envelope.payload)
      || typeof envelope.mac !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.mac)
      || envelope.payload.schema !== 'shipyard.planning-containment.v1'
      || !object(envelope.payload.identity) || !object(envelope.payload.snapshot))
    fail('CONTAINMENT_AUTHORITY_INVALID', 'original containment envelope is malformed');
  const mac = crypto.createHmac('sha256', state.key).update(stable(envelope.payload)).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(envelope.mac, 'hex'))
      || stable(envelope.payload.identity) !== stable(identity)
      || digest(stable(envelope.payload)) !== reference.sha256)
    fail('CONTAINMENT_AUTHORITY_INVALID', 'original containment envelope authentication failed');
  return validatePlanningContainmentSnapshot(envelope.payload.snapshot, identity);
}

function architectureSourceIdentity(project) {
  const root = fs.realpathSync(project);
  if (path.resolve(project) !== root) fail('SOURCE_AUTHORITY_INVALID', 'canonical source root contains a symlink');
  const top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  if (top !== root) fail('SOURCE_AUTHORITY_INVALID', 'canonical source must be its repository root');
  const common = execFileSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD^{commit}'], { encoding: 'utf8' }).trim();
  return { root, common_dir: fs.realpathSync(path.resolve(root, common)), head };
}

function architectureSourcePins(pins) {
  if (!Array.isArray(pins) || !pins.length || pins.length > 1000)
    fail('SOURCE_AUTHORITY_INVALID', 'complete source inventory is required');
  const seen = new Set();
  let bytes = 0;
  for (const pin of pins) {
    if (!object(pin) || typeof pin.path !== 'string'
        || !/^(?:\.planning\/architecture\/.+\.md|\.planning\/investigations\/.+\/DECISIONS\.md)$/.test(pin.path)
        || path.posix.normalize(pin.path) !== pin.path || pin.path.includes('\\')
        || seen.has(pin.path) || !Number.isSafeInteger(pin.bytes) || pin.bytes < 0
        || pin.bytes > ARCHIVE_MAX_BYTES || !/^[a-f0-9]{64}$/.test(pin.sha256 || ''))
      fail('SOURCE_AUTHORITY_INVALID', 'invalid complete source pin');
    seen.add(pin.path); bytes += pin.bytes;
  }
  if (bytes > ARCHIVE_MAX_BYTES) fail('SOURCE_AUTHORITY_INVALID', 'complete source corpus exceeds its byte bound');
  return pins.map(pin => ({ path: pin.path, bytes: pin.bytes, sha256: pin.sha256 })).sort((a, b) => a.path.localeCompare(b.path));
}

function assertArchitectureSourceStable(source, pins) {
  if (stable(architectureSourceIdentity(source.root)) !== stable(source))
    fail('SOURCE_AUTHORITY_INVALID', 'canonical source identity changed during assembly');
  const names = []; let count = 0;
  function visit(relative) {
    if (++count > 2000) fail('SOURCE_AUTHORITY_INVALID', 'canonical source inventory exceeds its bound');
    const absolute = path.join(source.root, relative);
    let stat;
    try { stat = fs.lstatSync(absolute); }
    catch (error) {
      if (error.code === 'ENOENT') fail('ARCHIVE_AUTHORITY_INVALID', 'canonical source inventory is missing: ' + relative);
      throw error;
    }
    if (stat.isSymbolicLink() || fs.realpathSync(absolute) !== absolute)
      fail('SOURCE_AUTHORITY_INVALID', 'canonical source inventory contains a symlink');
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute)) {
        if (names.length > 1000) fail('SOURCE_AUTHORITY_INVALID', 'canonical source inventory exceeds its bound');
        visit(relative + '/' + name);
      }
    } else if (stat.isFile() && relative.endsWith('.md')) names.push(relative);
  }
  visit('.planning/architecture');
  const expected = pins.filter(pin => pin.path.startsWith('.planning/architecture/')).map(pin => pin.path).sort();
  if (stable(names.sort()) !== stable(expected))
    fail('SOURCE_AUTHORITY_INVALID', 'complete canonical architecture membership changed');
}

function authenticateArchitectureSources(worktree, project, refs) {
  const source = architectureSourceIdentity(project), pins = architectureSourcePins(refs);
  if (planningIsTracked(source)) assertCommittedArchitectureSources(source, pins);
  else for (const pin of pins) {
    try { readPinnedArchiveFile(source.root, pin, 'local source'); }
    catch (error) {
      if (error.code === 'ENOENT') fail('ARCHIVE_AUTHORITY_INVALID', 'local source is missing: ' + pin.path);
      throw error;
    }
  }
  assertArchitectureSourceStable(source, pins);
  return { source, pins };
}

function planningIsTracked(source) {
  return execFileSync('git', ['-C', source.root, 'ls-tree', '--name-only', source.head, '--', '.planning'],
    { encoding: 'utf8' }).trim() !== '';
}

function assertCommittedArchitectureSources(source, pins) {
  for (const pin of pins) {
    let committed;
    try { committed = execFileSync('git', ['-C', source.root, 'show', source.head + ':' + pin.path],
      { maxBuffer: ARCHIVE_MAX_BYTES, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { fail('SOURCE_AUTHORITY_REQUIRED', 'architecture source is not committed at the canonical head: ' + pin.path); }
    if (committed.length !== pin.bytes || digest(committed) !== pin.sha256)
      fail('SOURCE_AUTHORITY_REQUIRED', 'architecture source differs from the canonical head: ' + pin.path);
    readPinnedArchiveFile(source.root, pin, 'committed source');
  }
}

function archiveInventory(worktree) {
  const root = path.join(worktree, ARTIFACT_ARCHIVE_DIR), paths = [];
  if (!fs.existsSync(root)) return paths;
  function visit(absolute) {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink() || fs.realpathSync(absolute) !== absolute)
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive inventory contains a symlink');
    if (stat.isDirectory()) {
      const children = fs.readdirSync(absolute).sort();
      if (absolute !== root && (path.dirname(absolute) !== root || !children.length))
        fail('ARCHIVE_AUTHORITY_INVALID', 'archive inventory contains unknown directory membership');
      for (const name of children) visit(path.join(absolute, name));
    } else if (stat.isFile()) paths.push(path.relative(worktree, absolute));
    else fail('ARCHIVE_AUTHORITY_INVALID', 'archive inventory contains a nonregular entry');
    if (paths.length > 3000) fail('ARCHIVE_AUTHORITY_INVALID', 'archive inventory exceeds its bound');
  }
  visit(root);
  return paths.sort();
}

function authenticatedArchivePins(worktreePath, { role } = {}) {
  const worktree = fs.realpathSync(worktreePath), inventory = archiveInventory(worktree);
  if (!inventory.length && !fs.existsSync(path.join(archiveAuthorityDirectory(worktree), 'catalogue.json'))) return [];
  let state;
  try { state = authorityState(worktree); }
  catch (error) { fail('ARCHIVE_AUTHORITY_REQUIRED', 'historical archives lack valid host authority: ' + error.message); }
  const pins = [], selected = [];
  for (const [dispatchId, record] of Object.entries(state.payload.records)) {
    if (!object(record) || record.dispatch_id !== dispatchId || record.receipt?.dispatch_id !== dispatchId
        || !['codex', 'claude'].includes(record.receipt.runtime) || record.receipt.compliance !== 'verified'
        || record.receipt.compliance_proof?.boundary !== 'adr-014.dispatch-boundary'
        || !Array.isArray(record.pins) || record.pins.length !== 3)
      fail('ARCHIVE_AUTHORITY_INVALID', 'archive catalogue has a malformed verified record');
    for (const pin of record.pins) {
      if (!object(pin) || !/^[a-f0-9]{64}$/.test(pin.sha256 || '')
          || typeof pin.path !== 'string' || !pin.path.startsWith(archiveRelative(dispatchId, ''))
          || pins.some(earlier => earlier.path === pin.path))
        fail('ARCHIVE_AUTHORITY_INVALID', 'archive catalogue has an invalid complete file pin');
      const content = readPinnedArchiveFile(worktree, pin, 'historical archive');
      if (digest(content) !== pin.sha256 || content.length !== pin.bytes)
        fail('ARCHIVE_AUTHORITY_INVALID', 'authenticated historical archive changed');
      pins.push(pin);
      if (record.receipt.role === role) {
        selected.push(pin.path === archiveRelative(dispatchId, MANIFEST_NAME)
          ? { ...pin, dispatch_id: dispatchId, sealed_at: record.sealed_at } : pin);
      }
    }
  }
  if (stable(inventory) !== stable(pins.map(pin => pin.path).sort()))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive membership differs from authenticated complete inventory');
  if (stable(archiveInventory(worktree)) !== stable(inventory))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive membership changed while authenticating');
  return (role ? selected : pins).sort((a, b) => a.path.localeCompare(b.path));
}

function reconciledRecordTicket(trusted) {
  const identities = [trusted.record.ticket, trusted.record.trace?.ticket,
    ...(Array.isArray(trusted.record.trace) ? trusted.record.trace.map(stage => stage?.ticket) : []),
    trusted.receipt.ticket, trusted.receipt.runtime_evidence?.ticket].filter(value => value !== undefined);
  if (!identities.length || identities.some(value => typeof value !== 'string' || !value.trim() || value !== identities[0]))
    fail('ARCHIVE_AUTHORITY_INVALID', 'original record and receipt ticket identities conflict');
  return identities[0];
}

function phaseRecordPins(dispatchId, pins) {
  if (!Array.isArray(pins) || pins.length !== 3 || new Set(pins.map(pin => pin.path)).size !== 3
      || pins.some(pin => !object(pin) || typeof pin.path !== 'string'
        || path.posix.dirname(pin.path) !== archiveRelative(dispatchId, '').replace(/\/$/, '')
        || !Number.isSafeInteger(pin.bytes) || pin.bytes < 0 || pin.bytes > ARCHIVE_MAX_BYTES
        || !/^[a-f0-9]{64}$/.test(pin.sha256 || ''))
      || !pins.some(pin => pin.path === archiveRelative(dispatchId, MANIFEST_NAME)))
    fail('ARCHIVE_AUTHORITY_INVALID', 'current family requires exactly three original pins');
  return pins.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })).sort((a, b) => a.path.localeCompare(b.path));
}

function registeredPhaseWorktrees(root) {
  return execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    .split('\n').filter(line => line.startsWith('worktree ')).map(line => path.resolve(line.slice(9)));
}

function archiveVerification() {
  const authorities = new Map(), objects = new Map();
  const snapshot = state => [state.directory, path.join(state.directory, 'hmac.key'), state.file]
    .map(file => ({ file, real: fs.realpathSync(file), stat: fs.lstatSync(file, { bigint: true }) }));
  const unchanged = retained => {
    for (const entry of retained) {
      const stat = fs.lstatSync(entry.file, { bigint: true });
      if (fs.realpathSync(entry.file) !== entry.real
          || ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'].some(field => stat[field] !== entry.stat[field]))
        fail('ARCHIVE_AUTHORITY_INVALID', 'archive authority changed during verification');
    }
  };
  return {
    authority(worktree) {
      const existing = authorities.get(worktree);
      if (existing) { unchanged(existing.snapshot); return existing.state; }
      const directory = archiveAuthorityDirectory(worktree);
      const before = snapshot({ directory, file: path.join(directory, 'catalogue.json') });
      const state = authorityState(worktree);
      unchanged(before);
      authorities.set(worktree, { state, snapshot: before });
      return state;
    },
    identity(worktree, commit, label) {
      const key = worktree + ':' + commit;
      if (!objects.has(key)) objects.set(key, gitObjectIdentity({}, worktree, commit, label));
      return objects.get(key);
    },
    finish() { for (const retained of authorities.values()) unchanged(retained.snapshot); },
  };
}

function selectedArchiveRecord(scope, row, trusted) {
  const state = scope.verification.authority(row.worktree);
  const record = state.payload.records[row.dispatch_id];
  const pins = phaseRecordPins(row.dispatch_id, row.pins);
  if (!record || record.dispatch_id !== row.dispatch_id || stable(record.receipt) !== stable(row.receipt)
      || stable(phaseRecordPins(row.dispatch_id, record.pins)) !== stable(pins))
    fail('ARCHIVE_AUTHORITY_INVALID', 'selected original catalogue record or pins differ');
  const family = fixedPath(row.worktree, archiveRelative(row.dispatch_id, ''), 'selected current family');
  const membership = () => {
    const stat = fs.lstatSync(family);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(family) !== family)
      fail('ARCHIVE_AUTHORITY_INVALID', 'selected current family is not a physical directory');
    return fs.readdirSync(family).map(name => path.relative(row.worktree, path.join(family, name)))
      .sort((a, b) => a.localeCompare(b));
  };
  if (stable(membership()) !== stable(pins.map(pin => pin.path)))
    fail('ARCHIVE_AUTHORITY_INVALID', 'selected complete family membership differs');
  const files = pins.map(pin => {
    const file = fixedPath(row.worktree, pin.path, 'selected current archive');
    if ((fs.lstatSync(file).mode & 0o777) !== 0o600)
      fail('ARCHIVE_AUTHORITY_INVALID', 'selected current archive mode differs');
    return { ...pin, content: readPinnedArchiveFile(row.worktree, pin, 'selected current archive').toString('utf8') };
  });
  const manifest = JSON.parse(files.find(pin => pin.path.endsWith('/' + MANIFEST_NAME)).content);
  if (manifest.schema !== ROLE_ARTIFACT_SCHEMA || manifest.version !== ENVELOPE_VERSION
      || manifest.repository_identity !== scope.identity.repository)
    fail('ARCHIVE_AUTHORITY_INVALID', 'selected manifest repository or schema differs');
  for (const [field, expected] of [['producer_dispatch', row.dispatch_id], ['producer_dispatch_id', row.dispatch_id],
    ['dispatch_id', row.dispatch_id], ['producer_launch', row.receipt.launch_id], ['runtime', row.receipt.runtime],
    ['role', row.receipt.role], ['worktree', row.worktree], ['worktree_realpath', row.worktree], ['policy_hash', row.receipt.policy_hash]])
    manifestValue(manifest, field, expected);
  manifestValue(manifest, manifest.artifact_kind === 'judgment' ? 'boundary_subject' : 'ticket', row.ticket);
  if (trusted) verifyDispatchContext(manifest, trusted);
  const evidenceName = JUDGMENT_ROLES.has(row.receipt.role) ? JUDGMENT_EVIDENCE_NAMES[row.receipt.role] : producerEvidenceName(row.receipt.role);
  for (const [name, declared] of [[evidenceName, manifest.files?.evidence], [FINDINGS_NAME, manifest.files?.findings]]) {
    const pin = pins.find(pin => pin.path === archiveRelative(row.dispatch_id, name));
    if (!pin || !object(declared) || stable(pin) !== stable({ path: declared.path, bytes: declared.bytes, sha256: declared.sha256 }))
      fail('ARCHIVE_AUTHORITY_INVALID', 'selected manifest complete original pins differ');
  }
  for (const [commit, tree, label] of [[manifest.head, manifest.head_tree, 'selected original head'],
    [manifest.base_commit, manifest.base_tree, 'selected original base']])
    if (scope.verification.identity(row.worktree, sha(commit, label), label).tree !== tree)
      fail('ARCHIVE_AUTHORITY_INVALID', 'selected original revision differs');
  if (stable(membership()) !== stable(pins.map(pin => pin.path)))
    fail('ARCHIVE_AUTHORITY_INVALID', 'selected membership changed while authenticating');
  return { worktree: row.worktree, dispatch_id: row.dispatch_id, receipt: row.receipt, files };
}

function phaseSubjectFields(subject) {
  const target = require('./architecture-target.cjs');
  return target.parseSubject('integrator', subject) || target.parseSubject('architecture-review', subject);
}

function authenticatedRecordSubject(record) {
  const retained = record.review_current;
  const original = record.receipt?.role === 'integrator'
    ? trustedRecord({ dispatchId: record.dispatch_id,
      boundaryStore: nonEmpty(retained?.receipt_store || record.receipt_store, 'aggregate original receipt store') }) : null;
  if (original && stable(original.receipt) !== stable(record.receipt))
    fail('ARCHIVE_AUTHORITY_INVALID', 'aggregate original receipt differs');
  const identities = [record.ticket, record.receipt?.ticket, record.receipt?.runtime_evidence?.ticket,
    ...(original ? [reconciledRecordTicket(original)] : [])]
    .filter(value => value !== undefined);
  if (identities.some(value => typeof value !== 'string' || !value || value !== identities[0]))
    fail('ARCHIVE_AUTHORITY_INVALID', 'aggregate candidate original receipt identity differs');
  return identities[0];
}

function originalReviewRetention(worktree, trusted) {
  const store = trusted.recorder.storeDir;
  const runtime = trusted.receipt.runtime_evidence;
  if (trusted.receipt.role !== 'arch-review' || trusted.receipt.runtime !== 'codex'
      || typeof store !== 'string' || !runtime?.focused_review || runtime.native_child_evidence) return null;
  const native = runtime.native_session_evidence;
  if (!object(native) || !/^[a-f0-9]{64}$/.test(native.sha256 || '') || native.session_id !== runtime.session_id) return null;
  const codexHome = require('./runtime-context.cjs').resolveCodexHome({ scriptDir: __dirname, env: process.env });
  try {
    const candidates = require('./codex-runtime-host.cjs').nativeSessionCandidates(path.join(codexHome, 'sessions'), native.session_id);
    if (candidates.length !== 1) return null;
    const file = candidates[0];
    const content = readImmutableFile(fs, file, 'original native review', 128 * 1024 * 1024);
    if (digest(content) !== native.sha256 || content.length !== native.bytes || fs.realpathSync(file) !== file) return null;
    return { schema: 'shipyard.review-baseline-authority.v1', receipt_store: fs.realpathSync(store),
      finalized_at: new Date().toISOString(), native: { path: file, bytes: content.length, sha256: digest(content) } };
  } catch { return null; }
}

function reviewGit(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 }).trimEnd();
}

function currentRuntimeEvidence(trusted) {
  const receipt = trusted.receipt;
  if (receipt.runtime === 'codex') return receipt.runtime_evidence;
  if (receipt.runtime === 'claude') return receipt;
  fail('REVIEW_NATIVE_INVALID', 'unsupported current native runtime');
}

function currentClaudeSemanticPin(trusted) {
  const runtime = currentRuntimeEvidence(trusted), pin = runtime.selection_evidence?.transcript;
  if (!object(pin) || typeof pin.path !== 'string')
    fail('REVIEW_NATIVE_REQUIRED', 'original second-runtime semantic transcript is required');
  if (path.isAbsolute(pin.path)) return pin;
  const parts = pin.path.split('/');
  if (parts.length !== 2 || !/^[A-Za-z0-9._-]+$/.test(parts[0]) || ['.', '..'].includes(parts[0])
      || parts[1] !== runtime.session_id + '.jsonl' || !path.isAbsolute(runtime.transcript?.path || ''))
    fail('REVIEW_NATIVE_INVALID', 'original second-runtime project/session reference differs');
  const saved = path.join(path.dirname(runtime.transcript.path), 'projects', ...parts);
  try { fs.lstatSync(saved); return { ...pin, path: saved }; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const home = process.env.HOME || require('node:os').homedir();
  const config = require('./runtime-context.cjs').resolveClaudeHome({ env: process.env });
  const root = path.resolve(config.startsWith('~/') ? path.join(home, config.slice(2)) : config, 'projects');
  return { ...pin, path: path.join(root, ...parts) };
}

function completedCurrentContract(parsed) {
  const records = parsed.records;
  const starts = records.flatMap((row, index) => row.type === 'turn.started' ? [index] : []);
  const ends = records.flatMap((row, index) => row.type === 'turn.completed' ? [index] : []);
  const messages = records.flatMap((row, index) => row.type === 'item.completed'
    && row.item?.type === 'agent_message' ? [index] : []);
  const ids = messages.map(index => records[index].item.id);
  if (!starts.length || starts.length !== ends.length || starts.length !== 1
      || starts.some((start, index) => start >= ends[index] || (index && start <= ends[index - 1]))
      || messages.some(index => !starts.some((start, turn) => index > start && index < ends[turn]))
      || ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length)
    fail('REVIEW_NATIVE_INVALID', 'current CLI lacks uniquely completed ordered turns and items');
  const current = messages.filter(index => index > starts.at(-1) && index < ends.at(-1));
  let contracts = 0;
  for (const index of current) {
    const text = records[index].item.text;
    if (typeof text !== 'string') fail('REVIEW_NATIVE_INVALID', 'current CLI message is not text');
    let value;
    try { value = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch {}
    if (object(value) && (value.review_contract !== undefined || value.verdict !== undefined || value.status !== undefined || value.outcome !== undefined)) contracts++;
  }
  const text = records[current.at(-1)]?.item.text;
  if (contracts !== 1 || typeof text !== 'string' || Buffer.byteLength(text) > 128 * 1024)
    fail('REVIEW_NATIVE_INVALID', 'one bounded terminal current contract is required');
  let result;
  try { result = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
  catch { fail('REVIEW_NATIVE_INVALID', 'terminal current contract is incomplete'); }
  if (!object(result) || (result.review_contract === undefined && result.verdict === undefined && result.status === undefined && result.outcome === undefined))
    fail('REVIEW_NATIVE_INVALID', 'terminal current result is not a role contract');
  return { text, result };
}

function originalCurrentResponse(trusted, result, evidence, retained) {
  const receipt = trusted.receipt, runtime = currentRuntimeEvidence(trusted);
  const pin = runtime?.transcript;
  if (!object(pin) || !path.isAbsolute(pin.path || '') || !Number.isSafeInteger(pin.bytes)
      || pin.bytes < 1 || pin.bytes > 128 * 1024 * 1024)
    fail('REVIEW_NATIVE_REQUIRED', 'complete original current native stream is required');
  const raw = readImmutableFile(fs, pin.path, 'current native stream', 128 * 1024 * 1024);
  if (raw.length !== pin.bytes || digest(raw) !== pin.sha256)
    fail('REVIEW_NATIVE_INVALID', 'original current native stream changed');
  if (receipt.role === 'code-review' && !raw.toString('utf8').endsWith('\n'))
    fail('REVIEW_NATIVE_INVALID', 'one complete original code-review turn is required');
  let original, text;
  if (receipt.runtime === 'codex') {
    const parsed = require('./codex-runtime-host.cjs').parseCodexStream(raw.toString('utf8'));
    if (parsed.session_id !== runtime.session_id)
      fail('REVIEW_NATIVE_INVALID', 'original current session differs');
    ({ text, result: original } = completedCurrentContract(parsed));
    const nativePin = retained?.native;
    if (!object(nativePin) || nativePin.sha256 !== runtime.native_session_evidence?.sha256
        || runtime.native_session_evidence?.session_id !== runtime.session_id)
      fail('REVIEW_NATIVE_REQUIRED', 'original current semantic consumption authority is required');
    const native = readImmutableFile(fs, nativePin.path, 'current native transcript', 128 * 1024 * 1024);
    if (native.length !== nativePin.bytes || digest(native) !== nativePin.sha256)
      fail('REVIEW_NATIVE_INVALID', 'original current native transcript changed');
    const parsedNative = require('./codex-runtime-host.cjs').parseNativeCodexTranscript(native.toString('utf8'), runtime.session_id);
    if (parsedNative.selections.some(value => value.model !== receipt.observed_model || value.effort !== receipt.observed_effort))
      fail('REVIEW_NATIVE_INVALID', 'current native role policy differs');
    const rows = native.toString('utf8').split('\n').filter(Boolean).map(JSON.parse);
    const finalsNative = rows.filter(row => row.type === 'response_item' && row.payload?.phase === 'final_answer');
    if (!finalsNative.length || finalsNative.at(-1).payload.content.map(block => block.text || '').join('') !== text)
      fail('REVIEW_NATIVE_INVALID', 'current native final differs from original stream');
    const starts = rows.filter(row => row.type === 'event_msg' && row.payload?.type === 'task_started');
    const complete = rows.filter(row => row.type === 'event_msg' && row.payload?.type === 'task_complete');
    if (starts.length !== 1 || complete.length !== 1 || finalsNative.length !== 1
        || complete[0].payload.turn_id !== starts[0].payload.turn_id || complete[0].payload.last_agent_message !== text
        || rows.indexOf(starts[0]) >= rows.indexOf(finalsNative[0]) || rows.indexOf(finalsNative[0]) >= rows.indexOf(complete[0]))
      fail('REVIEW_NATIVE_INVALID', 'current native completion is outside its unique original turn');
  } else if (receipt.runtime === 'claude') {
    const claudeRuntime = require('./claude-runtime-host.cjs');
    const parsed = claudeRuntime.parseClaudeStream(raw.toString('utf8'));
    if (!raw.toString('utf8').endsWith('\n') || parsed.session_id !== runtime.session_id
        || parsed.result?.type !== 'result' || parsed.records.at(-1) !== parsed.result || parsed.result.is_error === true)
      fail('REVIEW_NATIVE_INVALID', 'original second-runtime completion differs');
    original = parsed.result?.structured_output;
    if (!object(original) && typeof parsed.result?.result === 'string') {
      try { original = JSON.parse(parsed.result.result.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch {}
    }
    if (!object(original) || Buffer.byteLength(JSON.stringify(original)) > 128 * 1024)
      fail('REVIEW_NATIVE_INVALID', 'original second-runtime complete bounded JSON is required');
    if (receipt.role === 'code-review') {
      if (parsed.result.subtype !== 'success') fail('REVIEW_NATIVE_INVALID', 'original code-review turn did not complete');
      if (parsed.result.structured_output !== undefined && typeof parsed.result.result === 'string') {
        let terminal;
        try { terminal = JSON.parse(parsed.result.result.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch {}
        if (stable(terminal) !== stable(original)) fail('REVIEW_NATIVE_INVALID', 'original code-review terminal carriers disagree');
      }
    }
    const selection = runtime.selection_evidence, nativePin = currentClaudeSemanticPin(trusted);
    if (!object(selection) || selection.source !== 'claude-session-assistant-transcript'
        || selection.session_id !== runtime.session_id || selection.model !== receipt.observed_model
        || selection.effort !== receipt.observed_effort)
      fail('REVIEW_NATIVE_INVALID', 'original second-runtime session or selection differs');
    if (!object(nativePin) || !path.isAbsolute(nativePin.path || '') || !Number.isSafeInteger(nativePin.bytes)
        || nativePin.bytes < 1 || nativePin.bytes > 128 * 1024 * 1024)
      fail('REVIEW_NATIVE_REQUIRED', 'original second-runtime semantic transcript is required');
    const native = readImmutableFile(fs, nativePin.path, 'original second-runtime semantic transcript', 128 * 1024 * 1024);
    if (native.length !== nativePin.bytes || digest(native) !== nativePin.sha256 || !native.toString('utf8').endsWith('\n'))
      fail('REVIEW_NATIVE_INVALID', 'original second-runtime semantic transcript changed or is incomplete');
    const rows = [];
    for (const line of native.toString('utf8').split(/\r?\n/)) {
      if (!line) continue;
      if (rows.length >= 20000)
        fail('REVIEW_NATIVE_INVALID', 'original second-runtime semantic transcript exceeds its record contract');
      const row = JSON.parse(line);
      if (!object(row)) fail('REVIEW_NATIVE_INVALID', 'original second-runtime semantic transcript records must be objects');
      rows.push(row);
    }
    const observed = claudeRuntime.observedSelection(rows, runtime.session_id, receipt.applied_model, receipt.applied_effort);
    if (observed.model !== selection.model || observed.effort !== selection.effort
        || observed.assistant_records !== selection.assistant_records)
      fail('REVIEW_NATIVE_INVALID', 'original second-runtime native role policy differs');
    if (receipt.role === 'code-review'
        || receipt.role === 'arch-review' && original.review_contract === require('./codex-arch-review-context.cjs').FOCUSED_CONTRACT) {
      const answers = [];
      for (const row of rows) {
        if (row.type !== 'assistant' || row.sessionId !== runtime.session_id) continue;
        for (const block of row.message?.content || []) {
          let answer = block.input;
          if (!object(answer) && typeof block.text === 'string') {
            try { answer = JSON.parse(block.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); } catch {}
          }
          if (answer?.review_contract === original.review_contract) answers.push(answer);
        }
      }
      if (!answers.length || stable(answers.at(-1)) !== stable(original))
        fail('REVIEW_NATIVE_INVALID', 'current second-runtime stream differs from its original native answer');
    }
  } else fail('REVIEW_NATIVE_INVALID', 'unsupported current native runtime');
  if (receipt.role === 'code-review') return original;
  const { host_context: _nativeContext, evidence_markdown: markdown, ...nativeResult } = withoutHostTicketSet(original);
  const { host_context: _sealedContext, ...sealedResult } = withoutHostTicketSet(result);
  if (stable(nativeResult) !== stable(sealedResult)
      || (markdown !== undefined && (typeof markdown !== 'string' || markdown.trim() !== evidence.toString('utf8').trim())))
    fail('REVIEW_NATIVE_INVALID', 'sealed current result differs from original completed native bytes');
  return original;
}

function authenticateCurrentCoverage({ trusted, result, evidence, identity, retained }) {
  const runtime = trusted.receipt.runtime_evidence;
  const context = require('./codex-arch-review-context.cjs');
  if (trusted.receipt.role === 'arch-review' && trusted.receipt.runtime === 'claude'
      && result.review_contract === context.FOCUSED_CONTRACT) {
    originalCurrentResponse(trusted, result, evidence);
    const { packet } = originalInlinePacket(trusted);
    const packetDigest = digest(stable(packet));
    const binding = { ...packet.role_context?.focused, context_digest: packetDigest };
    context.validateFocusedResult(result, binding);
    require('./context-packet.cjs').validateContextPacket(packet, { root: originalPacketRoot(identity.worktree, packet), role: 'arch-review',
      subject: result.id, sourceRevision: identity.head, policyHash: trusted.receipt.policy_hash });
    if (binding.repository !== identity.repository.identity || binding.id !== trusted.record.ticket
        || binding.head !== identity.head || binding.base_commit !== identity.base_commit
        || binding.merge_base !== identity.merge_base || binding.base_tree !== identity.merge_base_tree
        || result.launch_digest !== digest(stable({ packet_digest: packetDigest, reference_digest: packet.role_context.reference_digest })))
      fail('REVIEW_NATIVE_INVALID', 'original focused inline input differs from current subject');
    authenticateSelectedReferences(trusted, result, identity.worktree, evidence);
    const reference = require('./claude-reference-content.cjs').loadClaudeReferenceContent('arch-review');
    if (stable({ sha256: digest(reference), bytes: Buffer.byteLength(reference) }) !== stable(packet.role_context.reference_digest))
      fail('REVIEW_NATIVE_INVALID', 'focused role instructions changed');
    const requiredSources = context.focusedProducerFiles('claude');
    const pins = packet.role_context.installed_files;
    if (!Array.isArray(pins) || pins.length !== requiredSources.length
        || requiredSources.some(name => pins.filter(pin => pin.path === name).length !== 1))
      fail('REVIEW_NATIVE_INVALID', 'focused producer source inventory differs');
    for (const pin of pins) {
      const bytes = readImmutableFile(fs, path.join(__dirname, pin.path), 'focused producer source', 16 * 1024 * 1024);
      if (digest(bytes) !== pin.sha256 || bytes.length !== pin.bytes) fail('REVIEW_NATIVE_INVALID', 'focused producer source changed');
    }
    return Object.freeze({ schema: 'shipyard.current-review-contract.v2', role: 'arch-review',
      contract: context.FOCUSED_CONTRACT, review_completeness: result.review_completeness,
      context_digest: result.context_digest, launch_digest: result.launch_digest });
  }
  if (trusted.receipt.role === 'arch-review' && (runtime?.focused_review !== undefined
      || result.review_contract === context.FOCUSED_CONTRACT || result.host_context?.focused !== undefined)) {
    if (trusted.receipt.runtime !== 'codex' || runtime?.focused_review?.review_contract !== context.FOCUSED_CONTRACT)
      fail('REVIEW_NATIVE_REQUIRED', 'focused review lacks original host launch authority');
    const binding = runtime.focused_review;
    context.validateFocusedResult(result, binding);
    if (binding.repository !== identity.repository.identity || binding.id !== trusted.record.ticket
        || binding.head !== identity.head || binding.base_commit !== identity.base_commit
        || binding.merge_base !== identity.merge_base || binding.base_tree !== identity.merge_base_tree
        || result.launch_digest !== binding.launch_digest)
      fail('REVIEW_NATIVE_INVALID', 'focused current subject differs from original launch');
    context.validateHistoricalContext({ result, receipt: trusted.receipt, dispatchId: trusted.dispatchId, evidence });
    retained ||= currentReviewRetention(identity.worktree, trusted);
    if (!retained && fs.existsSync(archiveAuthorityDirectory(identity.worktree))) {
      const state = authorityState(identity.worktree, false, false);
      const record = state.payload.records[trusted.dispatchId];
      if (record) {
        if (record.dispatch_id !== trusted.dispatchId || stable(record.receipt) !== stable(trusted.receipt))
          fail('REVIEW_NATIVE_INVALID', 'focused retained receipt differs from original authority');
        retained = record.review_current;
      }
    }
    retained ||= currentReviewRetention(identity.worktree, trusted);
    originalCurrentResponse(trusted, result, evidence, retained);
    for (const pin of result.host_context.installation.files) {
      const bytes = readImmutableFile(fs, path.join(pin.root, pin.path), 'focused installed source', 16 * 1024 * 1024);
      if (digest(bytes) !== pin.sha256 || bytes.length !== pin.bytes)
        fail('REVIEW_NATIVE_INVALID', 'focused installed source or instructions changed');
    }
    if (!result.host_context.installation.files.some(pin => pin.path === trusted.receipt.agent_file
        && pin.sha256 === trusted.receipt.agent_file_digest))
      fail('REVIEW_NATIVE_INVALID', 'focused instructions differ from original receipt');
    return Object.freeze({ schema: 'shipyard.current-review-contract.v2', role: 'arch-review',
      contract: context.FOCUSED_CONTRACT, review_completeness: result.review_completeness,
      context_digest: result.context_digest, launch_digest: result.launch_digest });
  }
  if (result.coverage !== undefined || result.reviewed_identity !== undefined)
    fail('REVIEW_COVERAGE_INVALID', 'unsupported inline current review contract');
  return null;
}

function originalInlinePacket(trusted) {
  const runtime = currentRuntimeEvidence(trusted);
  const pin = currentClaudeSemanticPin(trusted);
  if (!object(pin) || !path.isAbsolute(pin.path || '')) fail('REVIEW_NATIVE_REQUIRED', 'original inline semantic input is required');
  const raw = readImmutableFile(fs, pin.path, 'original inline semantic transcript', 128 * 1024 * 1024);
  if (raw.length !== pin.bytes || digest(raw) !== pin.sha256) fail('REVIEW_NATIVE_INVALID', 'original inline transcript changed');
  const packets = [];
  for (const row of raw.toString('utf8').split('\n').filter(Boolean).map(JSON.parse)) {
    if (row.type !== 'user' || row.sessionId !== runtime.session_id) continue;
    const content = row.message?.content;
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(block => block.text || '').join('') : '';
    for (const match of text.matchAll(/<AUTHENTICATED_CONTEXT_PACKET>\s*([\s\S]*?)\s*<\/AUTHENTICATED_CONTEXT_PACKET>/g))
      packets.push(require('./context-packet.cjs').decodeUniqueContent(JSON.parse(match[1])));
  }
  if (packets.length !== 1) fail('REVIEW_COVERAGE_INVALID', 'one complete original inline current packet is required');
  return { packet: packets[0], pin };
}

function originalPacketRoot(worktree, packet) {
  return require('./context-packet.cjs').authenticatedPlanningRoot(worktree,
    packet.role_context?.planning_reference);
}

function authenticateSelectedReferences(trusted, findings, worktree, evidence) {
  const refs = findings.host_context?.selected_refs;
  const context = require('./codex-arch-review-context.cjs');
  if (!refs) {
    if (findings.host_context?.source_root !== undefined
        || trusted.receipt.runtime === 'claude' && findings.review_contract === context.FOCUSED_CONTRACT)
      fail('REVIEW_NATIVE_INVALID', 'selected reference inventory is required');
    return;
  }
  let root, originalPacket, codexAuthority;
  if (trusted.receipt.runtime === 'claude') {
    const packet = originalInlinePacket(trusted).packet;
    originalPacket = packet;
    if (packet.role_context?.planning_reference && findings.host_context.graph_dir !== packet.role_context.planning_reference.directory)
      fail('REVIEW_NATIVE_INVALID', 'selected reference graph differs from original native input');
    root = originalPacketRoot(worktree, packet);
    const orderedReferences = entries => entries.map(entry => stable(entry)).sort();
    if (stable(orderedReferences(refs)) !== stable(orderedReferences(packet.required_refs.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })))))
      fail('REVIEW_NATIVE_INVALID', 'selected references differ from original native input');
  } else if (trusted.receipt.runtime === 'codex' && findings.review_contract === context.FOCUSED_CONTRACT) {
    context.validateHistoricalContext({ result: findings, receipt: trusted.receipt,
      dispatchId: trusted.dispatchId, evidence, worktree });
    root = findings.host_context.planning_reference !== undefined
      ? require('./context-packet.cjs').authenticatedPlanningRoot(worktree, findings.host_context.planning_reference)
      : fs.realpathSync(worktree);
    // @invariant: Codex completeness is the launch-authenticated full source_authority, never the focused selection.
    codexAuthority = findings.host_context.source_authority;
  } else {
    root = fs.realpathSync(worktree);
  }
  if ((originalPacket?.role_context?.planning_reference || findings.host_context.source_root !== undefined)
      && findings.host_context.source_root !== root)
    fail('REVIEW_NATIVE_INVALID', 'selected reference root differs from original native input');
  const architectureRefs = [];
  for (const source of refs) {
    if (source.path === '.planning/graph/delivery-state.json') continue;
    const content = readPinnedArchiveFile(root, source, 'current architecture context source').toString('utf8');
    if (/^(?:\.planning\/architecture\/.+\.md|\.planning\/investigations\/.+\/DECISIONS\.md)$/.test(source.path))
      architectureRefs.push({ ...source, content });
  }
  if (codexAuthority) {
    const pins = new Map(codexAuthority.pins.map(pin => [pin.path, stable({ path: pin.path, bytes: pin.bytes, sha256: pin.sha256 })]));
    for (const source of architectureRefs)
      if (pins.get(source.path) !== stable({ path: source.path, bytes: source.bytes, sha256: source.sha256 }))
        fail('SOURCE_AUTHORITY_INVALID', 'selected architecture source is outside the complete source authority: ' + source.path);
  }
  const authority = codexAuthority || originalPacket?.role_context?.source_authority;
  if (authority) {
    if (authority.source?.root !== root
        || stable(authenticateArchitectureSources(worktree, root, authority.pins)) !== stable(authority))
      fail('SOURCE_AUTHORITY_INVALID', 'original complete architecture source authority changed');
  } else if (architectureRefs.length) {
    authenticateArchitectureSources(worktree, root, originalPacket?.role_context?.adr_selection || architectureRefs);
  }
}

function originalNativePin(trusted) {
  if (trusted.receipt.runtime === 'claude') return currentClaudeSemanticPin(trusted);
  const runtime = trusted.receipt.runtime_evidence, native = runtime?.native_session_evidence;
  if (!native || native.session_id !== runtime.session_id) fail('REVIEW_NATIVE_REQUIRED', 'original native session pin is missing');
  const home = require('./runtime-context.cjs').resolveCodexHome({ scriptDir: __dirname, env: process.env });
  const candidates = require('./codex-runtime-host.cjs').nativeSessionCandidates(path.join(home, 'sessions'), native.session_id);
  if (candidates.length !== 1) fail('REVIEW_NATIVE_REQUIRED', 'original native session is missing or ambiguous');
  return { path: candidates[0], bytes: native.bytes, sha256: native.sha256 };
}

function currentReviewRetention(worktree, trusted) {
  if (trusted.receipt.role === 'code-review') {
    return { schema: 'shipyard.current-review-authority.v2', receipt_store: trusted.recorder.storeDir,
      native: originalNativePin(trusted) };
  }
  const original = originalReviewRetention(worktree, trusted);
  if (original) return original;
  return null;
}

function originalArchitectureTicketSet(trusted, manifest, findings, evidence, identity, retention, currentBinding) {
  const target = require('./architecture-target.cjs');
  const subject = target.PHASE_SUBJECT.exec(manifest.boundary_subject);
  if (manifest.role !== 'arch-review' || !subject) return findings.ticket_set;
  const context = require('./codex-arch-review-context.cjs'), semantic = require('./context-packet.cjs');
  let packet;
  if (trusted.receipt.runtime === 'claude') {
    originalCurrentResponse(trusted, findings, evidence);
    packet = originalInlinePacket(trusted).packet;
    semantic.validateContextPacket(packet, { root: originalPacketRoot(identity.worktree, packet), role: 'arch-review',
      subject: manifest.boundary_subject, sourceRevision: identity.head, policyHash: trusted.receipt.policy_hash });
  } else if (trusted.receipt.runtime === 'codex'
      && trusted.receipt.runtime_evidence?.focused_review?.review_contract === context.FOCUSED_CONTRACT) {
    originalCurrentResponse(trusted, findings, evidence, retention);
    const pin = retention?.native;
    if (!object(pin) || !path.isAbsolute(pin.path || ''))
      fail('REVIEW_NATIVE_REQUIRED', 'original focused semantic input is required');
    const raw = readImmutableFile(fs, pin.path, 'original focused semantic input', 128 * 1024 * 1024, pin.bytes);
    if (raw.length !== pin.bytes || digest(raw) !== pin.sha256)
      fail('REVIEW_NATIVE_INVALID', 'original focused semantic input changed');
    const packets = [];
    for (const row of raw.toString('utf8').split('\n').filter(Boolean).map(JSON.parse)) {
      if (row.type !== 'response_item' || row.payload?.type !== 'message' || row.payload.role !== 'user') continue;
      const text = (row.payload.content || []).map(block => block.text || '').join('');
      for (const match of text.matchAll(/<AUTHENTICATED_CONTEXT_PACKET>\s*([\s\S]*?)\s*<\/AUTHENTICATED_CONTEXT_PACKET>/g))
        packets.push(semantic.decodeUniqueContent(JSON.parse(match[1])));
    }
    if (packets.length !== 1 || packets[0].review_contract !== context.FOCUSED_CONTRACT
        || packets[0].digest !== findings.context_digest)
      fail('REVIEW_COVERAGE_INVALID', 'one complete original focused packet is required');
    packet = packets[0];
  } else fail('REVIEW_NATIVE_REQUIRED', 'original architecture input representation is required');
  const membership = packet.ticket_set || packet.role_context?.ticket_set;
  const packetDigest = packet.ticket_set_digest || packet.role_context?.ticket_set_digest;
  const refs = packet.refs || packet.required_refs;
  const originalSource = relative => {
    const matches = Array.isArray(refs) ? refs.filter(ref => ref.path === relative) : [];
    const ref = matches[0];
    if (matches.length !== 1 || typeof ref.content !== 'string'
        || Buffer.byteLength(ref.content) !== ref.bytes || digest(ref.content) !== ref.sha256)
      fail('REVIEW_COVERAGE_INVALID', 'complete original architecture membership source is required');
    return JSON.parse(ref.content);
  };
  if (stable(membership) !== stable(findings.ticket_set) || packetDigest !== manifest.ticket_set_digest
      || (packet.ticket || packet.subject) !== manifest.boundary_subject
      || (packet.pr?.head || packet.source_revision) !== identity.head
      || !Array.isArray(membership) || !membership.length || !object(membership[0].row))
    fail('REVIEW_COVERAGE_INVALID', 'original complete architecture membership differs');
  if (!currentBinding || currentBinding.subject !== manifest.boundary_subject
      || currentBinding.membership !== manifest.ticket_set_digest
      || stable(currentBinding.ticketSet) !== stable(membership)
      || (trusted.receipt.runtime === 'codex' && packet.graph?.sha256 !== currentBinding.graph_sha256))
    fail('REVIEW_COVERAGE_INVALID', 'focused original membership differs from the current binding');
  if (trusted.receipt.runtime === 'claude') {
    if (packet.role_context?.graph_source?.path !== '.planning/graph/tickets.json'
        || packet.role_context.graph_source.sha256 !== currentBinding.graph_sha256)
      fail('REVIEW_COVERAGE_INVALID', 'focused original graph source changed');
    const statePath = '.planning/graph/delivery-state.json';
    const stateRef = refs.find(ref => ref.path === statePath);
    originalSource(statePath);
    const bytes = readImmutableFile(fs, path.join(originalPacketRoot(identity.worktree, packet), statePath), 'current focused membership state', 8 * 1024 * 1024);
    if (digest(bytes) !== stateRef.sha256) fail('REVIEW_COVERAGE_INVALID', 'focused original state source changed');
  }
  return currentBinding.ticketSet;
}

function authenticatedCurrentArchive(worktree, record, manifest, findings, identity, currentBinding) {
  const retention = record.review_current;
  if (typeof retention?.receipt_store !== 'string')
    fail('REVIEW_COVERAGE_INVALID', 'original current retention is required');
  const trusted = trustedRecord({ dispatchId: record.dispatch_id, boundaryStore: retention.receipt_store });
  if (stable(trusted.receipt) !== stable(record.receipt) || record.receipt.role !== manifest.role
      || record.receipt.policy_hash !== require('./model-policy.cjs').POLICY_HASH)
    fail('REVIEW_COVERAGE_INVALID', 'original current catalogue role or policy differs');
  const verification = archiveVerification();
  selectedArchiveRecord({ identity: { repository: identity.repository.identity }, verification }, {
    worktree, dispatch_id: record.dispatch_id, ticket: manifest.boundary_subject,
    receipt: record.receipt, pins: record.pins,
  }, trusted);
  verification.finish();
  const evidence = readPinnedArchiveFile(worktree, manifest.files.evidence, 'complete original current evidence');
  if (manifest.role === 'arch-review') authenticateSelectedReferences(trusted, findings, identity.worktree, evidence);
  const ticketSet = originalArchitectureTicketSet(trusted, manifest, findings, evidence, identity, retention, currentBinding);
  const metadata = { ...trustedMetadata({ role: manifest.role }, trusted, identity), trusted };
  const data = judgmentResultData(findings, metadata, { phase: manifest.phase || findings.phase,
    ticketSet,
    ticketSetDigest: manifest.ticket_set_digest, pr: manifest.pr, base: manifest.base }, identity);
  const findingBytes = readPinnedArchiveFile(worktree, manifest.files.findings, 'complete original current findings');
  if (manifest.subject !== data.subject || manifest.boundary_subject !== metadata.ticket
      || stable(manifest.reviewed) !== stable(data.reviewed)
      || stable(manifest.envelope) !== stable(judgmentEnvelope(data, {
        evidence: { relative: manifest.files.evidence.path, content: evidence },
        findings: { relative: manifest.files.findings.path, content: findingBytes } })))
    fail('REVIEW_COVERAGE_INVALID', 'original complete current judgment envelope differs');
  const contract = authenticateCurrentCoverage({ trusted, result: findings, evidence, identity, retained: retention });
  if (stable(contract) !== stable(manifest.current_review || null))
    fail('REVIEW_COVERAGE_INVALID', 'declared original current contract differs');
  return contract;
}

function exactCurrentGitSubject(root, branch, head, baseName, baseCommit) {
  if (typeof branch !== 'string' || typeof baseName !== 'string'
      || !/^[A-Za-z0-9._/-]+$/.test(branch) || !/^[A-Za-z0-9._/-]+$/.test(baseName)
      || branch.includes('..') || baseName.includes('..') || branch.startsWith('-') || baseName.startsWith('-')) return false;
  try {
    const local = gitCommitIfPresent({}, root, 'refs/heads/' + branch);
    const remote = gitCommitIfPresent({}, root, 'refs/remotes/origin/' + branch);
    return (local || remote) === head && (!local || local === head) && (!remote || remote === head)
      && gitCommitIfPresent({}, root, 'refs/remotes/origin/' + baseName) === baseCommit;
  } catch { return false; }
}

function currentArchitectureVerdict({ worktreePath, pr, head, baseName, baseCommit, graphDir, headBranch, repo: requestedRepo, onCandidateRefusal }) {
  const root = fs.realpathSync(worktreePath);
  const common = fs.realpathSync(execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim());
  const directory = graphDir || path.join(root, '.planning/graph');
  let targetGraph;
  try { targetGraph = JSON.parse(fs.readFileSync(path.join(directory, 'tickets.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const targetBranch = headBranch || execFileSync('git', ['-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!exactCurrentGitSubject(root, targetBranch, head, baseName, baseCommit)) return null;
  const aggregateRequired = Object.values(targetGraph?.tickets || {}).some(row => row.epic === targetBranch);
  let selected = null;
  if (aggregateRequired) {
    selected = [];
    if (path.basename(directory) !== 'graph' || path.basename(path.dirname(directory)) !== '.planning'
        || fs.realpathSync(directory) !== path.resolve(directory))
      fail('ARCHIVE_AUTHORITY_INVALID', 'canonical phase graph directory is required');
    const project = fs.realpathSync(path.resolve(directory, '../..'));
    if (fs.realpathSync(execFileSync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()) !== common)
      fail('ARCHIVE_AUTHORITY_INVALID', 'phase graph belongs to another repository');
    const currentEpics = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
      .split('\n\n').map(block => Object.fromEntries(block.split('\n').map(line => {
        const separator = line.indexOf(' ');
        return separator < 0 ? [line, true] : [line.slice(0, separator), line.slice(separator + 1)];
      }))).filter(row => row.branch === 'refs/heads/' + targetBranch && row.HEAD === head && !row.prunable);
    if (currentEpics.length > 1000) fail('ARCHIVE_AUTHORITY_INVALID', 'selected current epic checkouts exceed their total bound');
    const candidates = new Set([root, project]);
    for (const row of currentEpics) {
      const checkout = fs.realpathSync(row.worktree);
      if (checkout !== path.resolve(row.worktree)) fail('ARCHIVE_AUTHORITY_INVALID', 'current epic checkout is not canonical');
      const actualCommon = fs.realpathSync(execFileSync('git', ['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim());
      const actualHead = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const actualBranch = execFileSync('git', ['-C', checkout, 'symbolic-ref', '--quiet', 'HEAD'], { encoding: 'utf8' }).trim();
      if (actualCommon !== common || actualHead !== head || actualBranch !== 'refs/heads/' + targetBranch)
        fail('ARCHIVE_AUTHORITY_INVALID', 'current epic checkout identity changed');
      candidates.add(checkout);
    }
    for (const worktree of candidates) {
      if (!fs.existsSync(path.join(archiveAuthorityDirectory(worktree), 'catalogue.json'))) continue;
      for (const record of Object.values(authorityState(worktree).payload.records)) {
        if (record.receipt?.role !== 'arch-review') continue;
        const subject = require('./architecture-target.cjs').PHASE_SUBJECT.exec(authenticatedRecordSubject(record));
        if (!subject || subject[2] !== common || Number(subject[4]) !== pr || subject[5] !== head || subject[6] !== baseCommit) continue;
        if (selected.length >= 1000) fail('ARCHIVE_AUTHORITY_INVALID', 'selected phase judgments exceed their total bound');
        selected.push({ worktree, record });
      }
    }
  }
  let current = null;
  const worktrees = selected ? [...new Set(selected.map(row => row.worktree))] : registeredPhaseWorktrees(root);
  for (const worktree of worktrees) {
    let records;
    if (aggregateRequired) {
      records = selected.filter(row => row.worktree === worktree).map(row => row.record);
    }
    else {
      // @invariant: an unauthenticated archive yields no verdict; it never hides another worktree's verdict.
      try {
        if (!authenticatedArchivePins(worktree).length) continue;
        records = Object.values(authorityState(worktree).payload.records);
      } catch (error) {
        if (typeof onCandidateRefusal === 'function') onCandidateRefusal({ worktree,
          code: error.code || 'ARCHIVE_AUTHORITY_INVALID', message: error.message });
        continue;
      }
    }
    for (const record of records) {
      if (record.receipt?.role !== 'arch-review') continue;
      // @contract: a record of an unrecognised or older shape is not a current verdict; skip it so the review is owed again.
      const manifestPin = record.pins?.find(pin => pin.path.endsWith('/' + MANIFEST_NAME));
      const owed = message => typeof onCandidateRefusal === 'function'
        && onCandidateRefusal({ dispatch_id: record.dispatch_id, code: 'ARCHIVE_AUTHORITY_INVALID', message });
      if (!manifestPin) { owed('architecture manifest pin is missing'); continue; }
      const manifest = JSON.parse(readPinnedArchiveFile(worktree, manifestPin, 'architecture manifest'));
      if (typeof manifest?.boundary_subject !== 'string'
          || aggregateRequired && manifest.boundary_subject !== authenticatedRecordSubject(record)) {
        owed('architecture manifest subject is missing or differs from its record'); continue;
      }
      if (manifest.role !== 'arch-review' || manifest.artifact_kind !== 'judgment'
          || manifest.producer_dispatch !== record.dispatch_id || manifest.repository_identity !== common
          || manifest.pr !== pr || manifest.head !== head || manifest.base_commit !== baseCommit
          || manifest.base?.replace(/^(?:refs\/remotes\/origin\/|origin\/)/, '') !== baseName
          || manifest.envelope?.verdict !== 'conform') continue;
      if (manifest.current_review?.contract !== require('./codex-arch-review-context.cjs').FOCUSED_CONTRACT) {
        owed('architecture verdict predates the focused review contract'); continue;
      }
      if (!manifest.files?.findings) { owed('architecture findings pin is missing'); continue; }
      const findings = JSON.parse(readPinnedArchiveFile(worktree, manifest.files.findings, 'architecture findings'));
      if (!object(findings) || findings.id !== manifest.boundary_subject || findings.pr !== pr || findings.head !== head
          || findings.base_tree !== manifest.merge_base_tree || findings.verdict !== 'conform'
          || findings.review_completeness !== 'complete') continue;
      let currentBinding;
      if (manifest.boundary_subject.startsWith('phase=')) {
        const directory = graphDir || findings.host_context?.graph_dir || path.join(root, '.planning/graph');
        const graphBytes = readImmutableFile(fs, path.join(directory, 'tickets.json'), 'current complete architecture graph', 8 * 1024 * 1024);
        const graph = JSON.parse(graphBytes);
        const raw = JSON.parse(fs.readFileSync(path.join(directory, 'delivery-state.json'), 'utf8'));
        const aggregate = require('./architecture-target.cjs').PHASE_SUBJECT.exec(manifest.boundary_subject);
        if (!aggregate) continue;
        const branch = headBranch || execFileSync('git', ['-C', worktree, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
        const repo = requestedRepo ?? findings.host_context?.phase_repo ?? null;
        if (requestedRepo !== undefined && requestedRepo !== repo) continue;
        const phases = new Set(Object.values(graph.tickets || {}).filter(row =>
          (row.repo ?? null) === repo && row.epic === branch).map(row => Number(String(row.phase).match(/^0*(\d+)/)?.[1])));
        if (phases.size !== 1 || !phases.has(Number(aggregate[1].split('-')[0]))) {
          owed('aggregate verdict requires one current phase'); continue;
        }
        const binding = require('./architecture-target.cjs').phaseBinding({ graph, state: raw.tickets || raw,
          phase: [...phases][0], repository: common, repo, branch, pr, head, base: baseCommit });
        if (binding.subject !== manifest.boundary_subject) continue;
        currentBinding = { ...binding, graph_sha256: digest(graphBytes) };
      }
      try {
        const identity = { worktree, repository: { root: manifest.repository_realpath, identity: common },
          head, head_tree: reviewGit(root, ['rev-parse', head + '^{tree}']), base: manifest.base, base_commit: baseCommit,
          base_tree: reviewGit(root, ['rev-parse', baseCommit + '^{tree}']), merge_base: reviewGit(root, ['merge-base', baseCommit, head]),
          merge_base_tree: manifest.merge_base_tree };
        if (reviewGit(root, ['rev-parse', identity.merge_base + '^{tree}']) !== identity.merge_base_tree) continue;
        authenticatedCurrentArchive(worktree, record, manifest, findings, identity, currentBinding);
      } catch (error) {
        if (typeof onCandidateRefusal === 'function') onCandidateRefusal({ dispatch_id: record.dispatch_id,
          code: error.code || 'ARCHIVE_AUTHORITY_INVALID', message: error.message });
        continue;
      }
      if (current && current.subject !== manifest.boundary_subject)
        fail('ARCHIVE_AUTHORITY_INVALID', 'aggregate verdict has ambiguous current repository selection');
      current = Object.freeze({ authenticated: true, verdict: 'conform', pr, head, base: baseName,
        base_commit: baseCommit, subject: manifest.boundary_subject, dispatch_id: record.dispatch_id });
      if (!aggregateRequired) return exactCurrentGitSubject(root, targetBranch, head, baseName, baseCommit) ? current : null;
    }
  }
  return exactCurrentGitSubject(root, targetBranch, head, baseName, baseCommit) ? current : null;
}

function assertArchiveInventory(worktreePath, pins) {
  const worktree = fs.realpathSync(worktreePath);
  if (!Array.isArray(pins) || new Set(pins.map(pin => pin.path)).size !== pins.length)
    fail('ARCHIVE_AUTHORITY_INVALID', 'complete archive inventory pins are malformed');
  const expected = pins.map(pin => pin.path).sort();
  if (stable(archiveInventory(worktree)) !== stable(expected))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive membership differs from authenticated complete inventory');
  for (const pin of pins) readPinnedArchiveFile(worktree, pin, 'authenticated complete archive');
  if (stable(archiveInventory(worktree)) !== stable(expected))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive membership changed while authenticating');
}

function historicalBookkeepingPins(worktreePath) {
  const worktree = fs.realpathSync(worktreePath);
  if (!fs.existsSync(path.join(archiveAuthorityDirectory(worktree), 'catalogue.json'))) return [];
  const { payload } = authorityState(worktree), pins = [];
  if (Array.isArray(payload.bookkeeping_state)) return payload.bookkeeping_state.map(pin => ({ ...pin }));
  for (const record of Object.values(payload.records)) {
    for (const pin of record.bookkeeping || []) {
      if (pin.path === '.planning/graph/provenance/' + record.dispatch_id + '.json') pins.push(pin);
      else if (pin.path !== '.planning/graph/dispatches.json')
        fail('ARCHIVE_AUTHORITY_INVALID', 'historical bookkeeping path is invalid');
    }
  }
  const store = (payload.latest_bookkeeping || []).find(pin => pin.path === '.planning/graph/dispatches.json');
  if (store) pins.push({ ...store, sha256: store.cleared_sha256 });
  return pins;
}

const PROVENANCE_MEMBER_PATH = /^\.planning\/graph\/provenance\/[A-Za-z0-9_.-]+\.json$/;
const PROVENANCE_NOISE_NAMES = new Set(['.DS_Store', '.gitkeep']);
const PROVENANCE_STAGING_BODY = '[A-Za-z0-9_.-]+\\.json\\.[0-9]+\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp';
const PROVENANCE_STAGING_NAME = new RegExp(`^${PROVENANCE_STAGING_BODY}$`);
const PROVENANCE_WRITER_NAME = new RegExp(`^\\.${PROVENANCE_STAGING_BODY}\\.tmp-[0-9]+$`);
// @invariant: only a regular file with a known noise or staging name is inert; it is never read, adopted or pinned.
function provenanceInert(directory, name) {
  if (!PROVENANCE_NOISE_NAMES.has(name) && !PROVENANCE_STAGING_NAME.test(name) && !PROVENANCE_WRITER_NAME.test(name)) return false;
  try { return fs.lstatSync(path.join(directory, name)).isFile(); } catch { return false; }
}
// @invariant: a member seen while the catalogue lock is held may be mid-publication, so it is judged after the lock is released.
function provenanceFindings(worktreePath) {
  let result = scanProvenance(worktreePath);
  if (!result.findings.some(item => item.code === 'LEGACY_HISTORY_UNKNOWN_MEMBER')) return result;
  let lockPath;
  try { lockPath = path.join(archiveAuthorityDirectory(fs.realpathSync(worktreePath)), 'catalogue.lock'); } catch { return result; }
  const deadline = Date.now() + ARCHIVE_LOCK_WAIT_MS;
  for (;;) {
    const held = fs.existsSync(lockPath);
    result = scanProvenance(worktreePath);
    if (!held || Date.now() >= deadline || !result.findings.some(item => item.code === 'LEGACY_HISTORY_UNKNOWN_MEMBER')) return result;
    sleepSync(25);
  }
}

// @invariant: a provenance file no authenticated pin names is unknown; this check reads and creates nothing.
function scanProvenance(worktreePath) {
  const worktree = fs.realpathSync(worktreePath);
  try {
    const directory = archiveAuthorityDirectory(worktree);
    if (protectedRecordsWithoutKey(directory))
      return { findings: [{ code: 'ARCHIVE_AUTHORITY_INVALID', path: '', detail: PROTECTED_RECORDS_NEED_KEY }], unreadable: null };
    let pinned = [];
    try { fs.lstatSync(path.join(directory, 'catalogue.json')); pinned = historicalBookkeepingPins(worktree).map(pin => pin.path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const provenance = fixedPath(worktree, '.planning/graph/provenance', 'host provenance directory');
    let stat = null;
    try { stat = fs.lstatSync(provenance); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory()))
      return { findings: [{ code: 'ARCHIVE_AUTHORITY_INVALID', path: '', detail: 'host bookkeeping directory is not physical' }], unreadable: null };
    const findings = [];
    for (const name of stat ? fs.readdirSync(provenance).sort() : []) {
      if (provenanceInert(provenance, name)) continue;
      const relative = '.planning/graph/provenance/' + name;
      if (!pinned.includes(relative))
        findings.push({ code: 'LEGACY_HISTORY_UNKNOWN_MEMBER', path: relative, detail: 'member is not an authenticated pin' });
      else if (!fs.lstatSync(path.join(provenance, name)).isFile())
        findings.push({ code: 'ARCHIVE_AUTHORITY_INVALID', path: relative, detail: 'authenticated member is not a regular file' });
    }
    return { findings, unreadable: null };
  } catch (error) {
    const code = error && error.code;
    if (typeof code === 'string' && code.startsWith('ARCHIVE_AUTHORITY_'))
      return { findings: [{ code: 'ARCHIVE_AUTHORITY_INVALID', path: '', detail: String(error.message).slice(0, 200) }], unreadable: null };
    if (error && (error.syscall || /^E[A-Z0-9]+$/.test(code || '')))
      return { findings: [], unreadable: { code: code || 'UNKNOWN', syscall: error.syscall || 'unknown' } };
    throw error;
  }
}

function writeArchiveCatalogue(state) {
  const envelope = { payload: state.payload,
    mac: crypto.createHmac('sha256', state.key).update(stable(state.payload)).digest('hex') };
  const serialized = JSON.stringify(envelope) + '\n';
  if (Buffer.byteLength(serialized) > ARCHIVE_MAX_BYTES)
    fail('ARCHIVE_AUTHORITY_INVALID', 'complete archive catalogue exceeds its bound');
  const temporary = state.file + '.' + crypto.randomUUID() + '.tmp';
  try {
    assertArchiveLock(state.payload.worktree);
    fs.writeFileSync(temporary, serialized, { flag: 'wx', mode: 0o600 });
    assertArchiveLock(state.payload.worktree);
    fs.renameSync(temporary, state.file);
  } finally { try { assertArchiveLock(state.payload.worktree); fs.unlinkSync(temporary); } catch {} }
}
function refuseProvenance(finding) {
  fail(finding.code, finding.code === 'LEGACY_HISTORY_UNKNOWN_MEMBER'
    ? 'unknown host provenance member before trusted mutation ' + finding.path : finding.detail,
  finding.path ? { path: finding.path } : {});
}

// @invariant: a project without a catalogue refuses unknown provenance before any authority directory or key exists.
function refuseUnknownProvenanceBeforeState(worktree) {
  try { fs.lstatSync(path.join(archiveAuthorityDirectory(worktree), 'catalogue.json')); return; }
  catch (error) { if (error.code !== 'ENOENT') return; }
  const { findings } = provenanceFindings(worktree);
  if (findings.length) refuseProvenance(findings[0]);
}

function trustedBookkeepingMutation(worktreePath, fn, writtenPaths = ['.planning/graph/dispatches.json']) {
  const worktree = fs.realpathSync(worktreePath);
  const allowed = relative => relative === '.planning/graph/dispatches.json'
    || PROVENANCE_MEMBER_PATH.test(relative);
  if (!Array.isArray(writtenPaths) || writtenPaths.some(relative => !allowed(relative)))
    fail('ARCHIVE_AUTHORITY_INVALID', 'trusted writer paths are malformed');
  refuseUnknownProvenanceBeforeState(worktree);
  return withArchiveAuthorityLock(worktree, () => {
    const state = authorityState(worktree, true);
    const previous = historicalBookkeepingPins(worktree);
    const validatedPrevious = [];
    const provenance = fixedPath(worktree, '.planning/graph/provenance', 'host bookkeeping directory');
    const inventory = () => {
      if (!fs.existsSync(provenance)) return [];
      const stat = fs.lstatSync(provenance);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail('ARCHIVE_AUTHORITY_INVALID', 'host bookkeeping directory is not physical');
      return fs.readdirSync(provenance).filter(name => !provenanceInert(provenance, name))
        .map(name => '.planning/graph/provenance/' + name).sort();
    };
    const authenticatedPaths = previous.map(pin => pin.path);
    const unknownMember = inventory().find(relative => !authenticatedPaths.includes(relative));
    if (unknownMember) refuseProvenance({ code: 'LEGACY_HISTORY_UNKNOWN_MEMBER', path: unknownMember });
    for (const pin of previous) {
      const legacy = !state.payload.bookkeeping_state && (state.payload.latest_bookkeeping || []).find(item => item.path === pin.path);
      let actual = pin;
      if (!Number.isSafeInteger(pin.bytes)) {
        const file = fixedPath(worktree, pin.path, 'authenticated bookkeeping');
        actual = { ...pin, bytes: fs.lstatSync(file).size };
      }
      if (legacy) {
        const file = fixedPath(worktree, pin.path, 'authenticated bookkeeping');
        const stat = fs.lstatSync(file);
        const content = readImmutableFile(fs, file, 'authenticated bookkeeping', ARCHIVE_MAX_BYTES, stat.size);
        const current = digest(content);
        if (current !== legacy.sha256 && current !== legacy.cleared_sha256)
          fail('ARCHIVE_AUTHORITY_INVALID', 'authenticated legacy bookkeeping changed before trusted mutation');
        actual = { ...pin, sha256: current, bytes: content.length };
      }
      readPinnedArchiveFile(worktree, actual, 'authenticated historical bookkeeping');
      validatedPrevious.push(actual);
    }
    assertArchiveLock(worktree);
    const result = fn();
    assertArchiveLock(worktree);
    for (const pin of validatedPrevious) {
      if (!writtenPaths.includes(pin.path))
        readPinnedArchiveFile(worktree, pin, 'undeclared authenticated bookkeeping');
    }
    const paths = [...new Set([...authenticatedPaths, ...writtenPaths])].sort();
    if (inventory().some(relative => !paths.includes(relative)))
      fail('ARCHIVE_AUTHORITY_INVALID', 'trusted mutation published an undeclared provenance member');
    state.payload.bookkeeping_state = paths.filter(relative =>
      validatedPrevious.some(pin => pin.path === relative && !writtenPaths.includes(relative))
      || fs.existsSync(fixedPath(worktree, relative, 'host bookkeeping')))
      .map(relative => {
        const retained = validatedPrevious.find(pin => pin.path === relative);
        if (retained && !writtenPaths.includes(relative)) return { ...retained };
        const file = fixedPath(worktree, relative, 'host bookkeeping');
        const stat = fs.lstatSync(file);
        const content = readImmutableFile(fs, file, 'host bookkeeping', ARCHIVE_MAX_BYTES, stat.size);
        return { path: relative, bytes: content.length, sha256: digest(content) };
      });
    writeArchiveCatalogue(state);
    return result;
  });
}

const archivePublicationFrames = [];
const ARCHIVE_LOCK_WAIT_MS = 5000;
const LOCK_OWNERSHIP_LOST = 'archive catalogue lock ownership was lost: it was taken over after outliving its TTL '
  + 'or removed while this session held it; retry the operation';

function archiveLockOwner(lockPath) {
  try { return JSON.parse(readImmutableFile(fs, path.join(lockPath, 'owner.json'), 'archive catalogue lock owner', 4096)); }
  catch { return undefined; }
}
function describeArchiveLockOwner(owner) {
  return (owner.label || 'an unlabelled session') + ' (pid ' + owner.pid + ', since ' + (owner.at || 'an unknown time') + ')';
}
function ownerPidIsLive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function withArchiveAuthorityLock(worktree, fn) {
  const active = archivePublicationFrames.at(-1);
  if (active?.worktree === worktree) { assertArchiveLock(worktree); return fn(); }
  const state = authorityState(worktree, true);
  const lockPath = path.join(state.directory, 'catalogue.lock');
  let stat = null;
  try { stat = fs.lstatSync(lockPath); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory())
      fail('ARCHIVE_AUTHORITY_BUSY', 'archive catalogue lock is not a physical directory: a file or symlink sits where '
        + 'the lock directory belongs; remove ' + lockPath + ' and retry');
    const owner = archiveLockOwner(lockPath);
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && ownerPidIsLive(owner.pid)
        && !(Date.now() - Date.parse(owner.at) < DEFAULT_TTL_MS))
      fail('ARCHIVE_AUTHORITY_BUSY', 'archive catalogue lock owner record ' + describeArchiveLockOwner(owner)
        + ' is older than the lock TTL (' + DEFAULT_TTL_MS / 1000 + ' s) or has no readable time, and its pid may '
        + 'have been reused by an unrelated process; end pid ' + owner.pid + ' if it is not a Shipyard session, then retry',
      { pid: owner.pid });
  }
  let lock;
  try { lock = acquire(state.directory, 'catalogue', { waitMs: ARCHIVE_LOCK_WAIT_MS, label: 'role-archive-authority' }); }
  catch (error) { fail('ARCHIVE_AUTHORITY_BUSY', error.message); }
  if (!lock) {
    const holder = archiveLockOwner(lockPath);
    fail('ARCHIVE_AUTHORITY_BUSY', 'archive catalogue lock is held by '
      + (holder ? describeArchiveLockOwner(holder) : 'another session') + ' and stayed held for '
      + ARCHIVE_LOCK_WAIT_MS + ' ms; retry when it finishes', holder ? { pid: holder.pid } : {});
  }
  const frame = { worktree, lockOnly: true, lock };
  archivePublicationFrames.push(frame);
  try { assertArchiveLock(worktree); return fn(); } finally { archivePublicationFrames.pop(); lock.release(); }
}
function assertArchiveLock(worktree) {
  const frame = [...archivePublicationFrames].reverse().find(item => item.worktree === worktree && item.lock);
  let owner;
  try {
    const stat = fs.lstatSync(frame.lock.path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('lock is not physical');
    owner = JSON.parse(readImmutableFile(fs, path.join(frame.lock.path, 'owner.json'), 'archive catalogue lock owner', 4096));
  } catch { fail('ARCHIVE_AUTHORITY_BUSY', LOCK_OWNERSHIP_LOST); }
  if (!frame?.lock.owner.token || owner?.token !== frame.lock.owner.token)
    fail('ARCHIVE_AUTHORITY_BUSY', LOCK_OWNERSHIP_LOST);
}

function withArchivePublication(worktree, fn) {
  return withArchiveAuthorityLock(worktree, () => {
    const inherited = [...archivePublicationFrames].reverse().find(item => item.worktree === worktree && item.lock);
    const frame = { worktree, lock: inherited.lock, created: [], directories: [] };
    archivePublicationFrames.push(frame);
    try { return fn(); }
    catch (error) {
      for (const member of frame.created.reverse()) {
        try { const stat = fs.lstatSync(member.path);
          if (stat.dev === member.dev && stat.ino === member.ino) { assertArchiveLock(worktree); fs.unlinkSync(member.path); }
        } catch {}
      }
      for (const directory of frame.directories.reverse()) {
        try { const stat = fs.lstatSync(directory.path);
          if (stat.dev === directory.dev && stat.ino === directory.ino) { assertArchiveLock(worktree); fs.rmdirSync(directory.path); }
        } catch {}
      }
      throw error;
    } finally { archivePublicationFrames.pop(); }
  });
}

function preflightArchiveCatalogue(worktree, trusted, manifestPath, manifest, manifestBytes, findingsBytes) {
  if (manifestBytes.length > ARCHIVE_MAX_BYTES)
    fail('ARTIFACT_WRITE', 'complete archive manifest exceeds its complete-byte bound');
  const pins = [{ path: path.relative(worktree, manifestPath), sha256: digest(manifestBytes), bytes: manifestBytes.length },
    ...[manifest.files.evidence, manifest.files.findings].map(pin => ({ path: pin.path, sha256: pin.sha256, bytes: pin.bytes }))];
  if (pins.some(pin => pin.bytes > ARCHIVE_MAX_BYTES))
    fail('ARTIFACT_WRITE', 'complete archive member exceeds its complete-byte bound');
  const state = authorityState(worktree, true);
  const record = { dispatch_id: trusted.dispatchId, receipt: trusted.receipt, pins,
    bookkeeping: trusted.receipt.role === 'arch-review' ? JSON.parse(findingsBytes).host_context?.bookkeeping || [] : [] };
  const candidate = { ...state.payload, records: { ...state.payload.records, [trusted.dispatchId]: record },
    ...(record.bookkeeping.length ? { latest_bookkeeping: record.bookkeeping } : {}) };
  const envelope = { payload: candidate, mac: crypto.createHmac('sha256', state.key).update(stable(candidate)).digest('hex') };
  if (Buffer.byteLength(JSON.stringify(envelope) + '\n') > ARCHIVE_MAX_BYTES)
    fail('ARCHIVE_AUTHORITY_INVALID', 'complete archive catalogue exceeds its bound before publication');
}

function retainArchiveAuthority(worktree, trusted, manifestPath, manifestDigest) {
  const manifestBytes = readPinnedArchiveFile(worktree, { path: path.relative(worktree, manifestPath),
    sha256: manifestDigest, bytes: fs.lstatSync(manifestPath).size }, 'validated archive manifest');
  if (digest(manifestBytes) !== manifestDigest) fail('ARCHIVE_AUTHORITY_INVALID', 'validated archive changed before retention');
  const manifest = JSON.parse(manifestBytes);
  const pins = [{ path: path.relative(worktree, manifestPath), sha256: manifestDigest, bytes: manifestBytes.length }];
  for (const reference of [manifest.files.evidence, manifest.files.findings]) {
    const content = readPinnedArchiveFile(worktree, reference, 'validated archive');
    if (digest(content) !== reference.sha256 || content.length !== reference.bytes)
      fail('ARCHIVE_AUTHORITY_INVALID', 'validated complete archive changed before retention');
    pins.push({ path: reference.path, sha256: reference.sha256, bytes: reference.bytes });
  }
  return withArchiveAuthorityLock(worktree, () => {
  const state = authorityState(worktree, true);
  const findings = JSON.parse(readPinnedArchiveFile(worktree, manifest.files.findings, 'validated findings'));
  const bookkeeping = trusted.receipt.role === 'arch-review' ? findings.host_context?.bookkeeping || [] : [];
  const record = { dispatch_id: trusted.dispatchId, receipt: trusted.receipt, pins, bookkeeping,
    ...((require('./architecture-target.cjs').PHASE_SUBJECT.test(manifest.boundary_subject || '')
      || require('./architecture-target.cjs').parseSubject('integrator', manifest.boundary_subject || ''))
      ? { ticket: reconciledRecordTicket(trusted), receipt_store: trusted.recorder.storeDir } : {}) };
  const previous = state.payload.records[trusted.dispatchId];
  if (trusted.receipt.role === 'code-review' || (trusted.receipt.role === 'integrator' && !previous)) {
    const last = Math.max(0, ...Object.values(state.payload.records).map(item => Date.parse(item.sealed_at) || 0));
    record.sealed_at = previous?.sealed_at || new Date(Math.max(Date.now(), last + 1)).toISOString();
  } else if (trusted.receipt.role === 'integrator' && previous?.sealed_at !== undefined) {
    record.sealed_at = previous.sealed_at;
  }
  if (manifest.current_review) {
    const retention = previous?.review_current || currentReviewRetention(worktree, trusted);
    if (trusted.receipt.runtime === 'codex' && !retention)
      fail('REVIEW_NATIVE_REQUIRED', 'current native retention is unavailable');
    record.review_current = retention || { schema: 'shipyard.current-review-authority.v2', receipt_store: trusted.recorder.storeDir };
  }
  if (bookkeeping.length) state.payload.latest_bookkeeping = bookkeeping;
  if (state.payload.records[trusted.dispatchId]
      && stable(state.payload.records[trusted.dispatchId]) !== stable(record))
    fail('ARCHIVE_AUTHORITY_INVALID', 'archive retention cannot replace authenticated historical bytes');
  state.payload.records[trusted.dispatchId] = record;
  writeArchiveCatalogue(state);
  });
}

function retainExecutorHistory(worktree, trusted, manifest, manifestBytes, files) {
  const fsApi = fs;
  ensureArchiveDirectory(fsApi, worktree, trusted.dispatchId);
  const members = [[MANIFEST_NAME, manifestBytes], [PR_BODY_NAME, files.pr_body.content], [EVIDENCE_NAME, files.evidence.content]];
  const pins = members.map(([name, content]) => {
    const file = archivePath(worktree, trusted.dispatchId, name, 'executor history');
    writeImmutableArtifactFile(fsApi, file, content, 'executor history', ARCHIVE_MAX_BYTES);
    return { path: path.relative(worktree, file), bytes: content.length, sha256: digest(content) };
  });
  const state = authorityState(worktree, true);
  const record = { dispatch_id: trusted.dispatchId, receipt: trusted.receipt, pins, bookkeeping: [],
    executor_head: manifest.head, receipt_store: trusted.recorder.storeDir || null };
  const previous = state.payload.records[trusted.dispatchId];
  if (previous && stable(previous) !== stable(record)) fail('ARCHIVE_AUTHORITY_INVALID', 'executor history already has different authenticated bytes');
  state.payload.records[trusted.dispatchId] = record;
  assertArchiveLock(worktree);
  writeArchiveCatalogue(state);
}

function prepareExecutorArtifact(input, worktree, fsApi) {
  const file = fixedPath(worktree, MANIFEST_NAME, 'executor artifact');
  if (!fsApi.existsSync(file)) return Object.freeze({ path: file, cleared: false });
  return withArchiveAuthorityLock(worktree, () => {
    if (!fsApi.existsSync(file)) return Object.freeze({ path: file, cleared: false });
    const current = readImmutableFile(fsApi, file, 'executor artifact');
    let manifest;
    try { manifest = JSON.parse(current); } catch { fail('INVALID_ARTIFACT', 'executor artifact is not valid JSON'); }
    let state = authorityState(worktree, true);
    if (!state.payload.records[manifest.producer_dispatch] && input.artifactDigest) {
      if (input.artifactDigest !== digest(current)) fail('ARTIFACT_DIGEST_MISMATCH', 'legacy executor manifest differs from its supplied original digest');
      const trusted = trustedRecord({ ...input, dispatchId: manifest.producer_dispatch });
      const identity = gitIdentity({ ...input, base: manifest.base_commit }, worktree);
      identity.head = git(input, worktree, ['rev-parse', '--verify', manifest.head + '^{commit}'], 'historical executor HEAD');
      identity.head_tree = git(input, worktree, ['rev-parse', '--verify', manifest.head + '^{tree}'], 'historical executor tree');
      identity.base = manifest.base;
      expectedManifest({ ...input, manifest, base: manifest.base, ticket: manifest.ticket }, trusted, identity);
      const prBody = verifyFileReference(fsApi, worktree, manifest.files.pr_body, PR_BODY_NAME);
      const evidence = verifyFileReference(fsApi, worktree, manifest.files.evidence, EVIDENCE_NAME);
      retainExecutorHistory(worktree, trusted, manifest, current, { pr_body: prBody, evidence });
      state = authorityState(worktree);
    }
    const record = state.payload.records[manifest.producer_dispatch];
    if (!record || record.receipt?.role !== 'executor' || record.executor_head !== manifest.head) {
      fail('ARCHIVE_AUTHORITY_REQUIRED', 'executor history lacks authenticated retention; retain the original artifact with its boundary receipt before preparing a successor');
    }
    const retained = record.pins.find(pin => pin.path === archiveRelative(record.dispatch_id, MANIFEST_NAME));
    if (!retained || !readPinnedArchiveFile(worktree, retained, 'authenticated executor history').equals(current)) {
      fail('ARTIFACT_DIGEST_MISMATCH', 'current executor manifest differs from authenticated history');
    }
    for (const pin of record.pins) readPinnedArchiveFile(worktree, pin, 'authenticated executor history');
    const live = git(input, worktree, ['rev-parse', '--verify', 'HEAD^{commit}'], 'executor HEAD');
    if (manifest.worktree_realpath !== worktree) fail('STALE_ARTIFACT', 'executor history belongs to another worktree');
    if (manifest.head === live && input.newAttempt !== true) return Object.freeze({ path: file, cleared: false });
    if (git(input, worktree, ['merge-base', manifest.head, live], 'executor ancestor') !== manifest.head) {
      fail('STALE_ARTIFACT', 'executor history is not an ancestor of current HEAD');
    }
    assertArchiveLock(worktree);
    if (!readImmutableFile(fsApi, file, 'executor artifact').equals(current)) fail('ARTIFACT_WRITE', 'executor artifact changed during preparation');
    fsApi.unlinkSync(file);
    return Object.freeze({ path: file, cleared: true, archive_path: path.join(worktree, retained.path),
      archive_digest: retained.sha256, previous_head: manifest.head });
  });
}

function prepareRoleArtifact(value, options) {
  const input = normalizeCall(value, options);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const role = input.role;
  if (role === 'executor') return prepareExecutorArtifact(input, worktree, fsApi);
  if (!REPAIR_ROLES.has(role) && role !== 'drift-check' && !JUDGMENT_ROLES.has(role)) {
    fail('INVALID_ARTIFACT', `role artifact preparation does not support ${role}`);
  }
  const defaultName = JUDGMENT_ROLES.has(role)
    ? judgmentEvidenceName(role, input.phase)
    : producerEvidenceName(role);
  const requested = input.evidencePath || input.evidence_path || defaultName;
  const file = JUDGMENT_ROLES.has(role)
    ? judgmentEvidencePath(fsApi, worktree, role, requested, 'complete judgment evidence', input.phase)
    : fixedPath(worktree, producerEvidenceName(role), 'producer evidence');
  assertContainedRegularPath(
    fsApi,
    worktree,
    file,
    JUDGMENT_ROLES.has(role) ? 'complete judgment evidence' : 'producer evidence',
  );
  let stat;
  try {
    stat = fsApi.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return Object.freeze({ path: file, relative: path.relative(worktree, file), cleared: false });
    }
    fail('ARTIFACT_PATH_ESCAPE', `producer evidence could not be inspected: ${error.message}`, { path: file });
  }
  if (stat.isSymbolicLink()) fail('ARTIFACT_PATH_ESCAPE', 'producer evidence may not be a symlink', { path: file });
  if (!stat.isFile()) fail('INVALID_ARTIFACT', 'producer evidence must be a regular file', { path: file });
  try {
    fsApi.unlinkSync(file);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      fail('ARTIFACT_WRITE', `producer evidence could not be rotated: ${error.message}`, { path: file });
    }
  }
  return Object.freeze({ path: file, relative: path.relative(worktree, file), cleared: true });
}

function sha(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/i.test(value)) {
    fail('INVALID_ARTIFACT', `${label} must be a full 40-character Git object id`);
  }
  return value.toLowerCase();
}

function archiveRelative(dispatchId, name) {
  return path.join(ARTIFACT_ARCHIVE_DIR, digest(dispatchId), name);
}

function archivePath(worktree, dispatchId, name, label) {
  return fixedPath(worktree, archiveRelative(dispatchId, name), label);
}

function ensureArchiveDirectory(fsApi, worktree, dispatchId) {
  const archiveRoot = fixedPath(worktree, ARTIFACT_ARCHIVE_DIR, 'artifact archive');
  const dispatchRoot = fixedPath(worktree, archiveRelative(dispatchId, ''), 'dispatch artifact archive');
  for (const directory of [archiveRoot, dispatchRoot]) {
    let stat;
    try {
      stat = fsApi.lstatSync(directory);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        try {
          assertArchiveLock(worktree);
          fsApi.mkdirSync(directory, { recursive: true, mode: 0o700 });
          stat = fsApi.lstatSync(directory);
          const frame = archivePublicationFrames.at(-1);
          if (frame?.directories) frame.directories.push({ path: directory, dev: stat.dev, ino: stat.ino });
        } catch (mkdirError) {
          fail('ARTIFACT_WRITE', `artifact archive directory could not be created: ${mkdirError.message}`, {
            path: directory,
          });
        }
      } else {
        fail('ARTIFACT_PATH_ESCAPE', `artifact archive directory could not be inspected: ${error.message}`, {
          path: directory,
        });
      }
    }
    if (stat.isSymbolicLink()) fail('ARTIFACT_PATH_ESCAPE', 'artifact archive directory may not be a symlink', { path: directory });
    if (!stat.isDirectory()) fail('INVALID_ARTIFACT', 'artifact archive path must be a directory', { path: directory });
  }
  return dispatchRoot;
}

function writeImmutableArtifactFile(fsApi, file, content, label, maximum) {
  const value = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(String(content), 'utf8');
  maximum ??= ARCHIVE_MAX_BYTES;
  if (value.length > maximum) fail('ARTIFACT_WRITE', label + ' exceeds its complete-byte bound');
  try {
    fsApi.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (fsApi.existsSync(file)) {
      const existing = readImmutableFile(fsApi, file, label, maximum, maximum === undefined ? undefined : value.length);
      if (!existing.equals(value)) {
        fail('ARTIFACT_WRITE', `${label} already exists with different bytes`, { path: file });
      }
      return existing;
    }
    const temp = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    const frame = archivePublicationFrames.at(-1);
    if (frame) assertArchiveLock(frame.worktree);
    fsApi.writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
    try {
      // link() keeps a retry from replacing an archive that has already been
      // authenticated for this dispatch.
      if (frame) assertArchiveLock(frame.worktree);
      fsApi.linkSync(temp, file);
      if (frame?.created) { const stat = fsApi.lstatSync(file); frame.created.push({ path: file, dev: stat.dev, ino: stat.ino }); }
    } catch (error) {
      if (error && error.code !== 'EEXIST') throw error;
      const existing = readImmutableFile(fsApi, file, label, maximum, maximum === undefined ? undefined : value.length);
      if (!existing.equals(value)) {
        fail('ARTIFACT_WRITE', `${label} was published concurrently with different bytes`, { path: file });
      }
      return existing;
    } finally {
      try { if (frame) assertArchiveLock(frame.worktree); fsApi.unlinkSync(temp); } catch (_) { /* linked or raced */ }
    }
    return value;
  } catch (error) {
    if (error && error.name === 'DispatchBoundaryError') throw error;
    fail('ARTIFACT_WRITE', `${label} could not be archived: ${error.message}`, { path: file });
  }
}

function dispatchContextFor(trusted) {
  const resolution = object(trusted.record.resolution) ? trusted.record.resolution : {};
  const signals = object(resolution.signals) ? resolution.signals : {};
  return {
    signals,
    signature_state: signals.signatureState,
    predecessor_dispatch_id: trusted.record.predecessor_dispatch_id,
    predecessor_consumer_id: trusted.record.predecessor_consumer_id,
  };
}

function verifyDispatchContext(manifest, trusted) {
  const expected = dispatchContextFor(trusted);
  if (!object(manifest.dispatch_context)
      || stable(manifest.dispatch_context.signals) !== stable(expected.signals)
      || manifest.dispatch_context.signature_state !== expected.signature_state
      || manifest.dispatch_context.predecessor_dispatch_id !== expected.predecessor_dispatch_id
      || manifest.dispatch_context.predecessor_consumer_id !== expected.predecessor_consumer_id) {
    fail('STALE_ARTIFACT', 'artifact dispatch context does not match the authenticated receipt chain', {
      dispatch_id: trusted.dispatchId,
    });
  }
}

function repairResultData(result, metadata, input) {
  assertAgentReceiptIsNotForged(result, metadata.trusted);
  if (!object(result)) fail('INVALID_RESULT', 'repair result must be an object');
  if (result.id !== metadata.ticket) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'repair result id does not match the authenticated ticket', {
      expected_ticket: metadata.ticket,
      actual_id: result.id,
    });
  }
  const expectedPr = input.pr === undefined ? input.prNumber : input.pr;
  roleNumber(expectedPr, 'repair PR');
  if (result.pr !== expectedPr) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'repair result PR does not match the authenticated repair target', {
      expected_pr: expectedPr,
      actual_pr: result.pr,
    });
  }
  if (!['fixed', 'no-op', 'escalate'].includes(result.status)) {
    fail('INVALID_RESULT', 'repair result status must be fixed, no-op, or escalate', { status: result.status });
  }
  if (typeof result.pushed !== 'boolean') fail('INVALID_RESULT', 'repair result pushed must be boolean');
  const notes = roleText(result.notes, 'repair notes');
  const hypothesis = roleText(result.hypothesis, 'repair hypothesis');
  return {
    status: result.status,
    pushed: result.pushed,
    pr: expectedPr,
    notes,
    hypothesis,
  };
}

function arrayOfText(value, label) {
  if (!Array.isArray(value)) fail('INVALID_RESULT', `${label} must be an array`);
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || item.trim() === '' || /[\u0000\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item)) {
      fail('INVALID_RESULT', `${label}[${index}] must be non-empty text`);
    }
  }
  return value;
}

function driftFindingIds(moved) {
  const ids = [];
  const seen = new Set();
  for (const [index, finding] of moved.entries()) {
    let id;
    if (object(finding)) {
      id = finding.id || finding.drift_id || finding.finding_id;
      if (typeof id !== 'string' || id.trim() === '') {
        fail('MISSING_DRIFT_ID', `drift finding ${index} has no id`);
      }
      if (/\s/.test(id) || /[\u0000-\u001f\u007f]/.test(id)) {
        fail('INVALID_RESULT', `drift finding ${index} id is not a compact identity`);
      }
    } else {
      fail('MISSING_DRIFT_ID', `drift finding ${index} must be an object with an id`);
    }
    if (seen.has(id)) fail('DUPLICATE_DRIFT_ID', `drift finding id ${id} appears more than once`);
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function driftResultData(result, metadata) {
  assertAgentReceiptIsNotForged(result, metadata.trusted);
  if (!object(result)) fail('INVALID_RESULT', 'drift result must be an object');
  if (result.id !== metadata.ticket) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'drift result id does not match the authenticated ticket', {
      expected_ticket: metadata.ticket,
      actual_id: result.id,
    });
  }
  if (!['fresh', 'drifted'].includes(result.verdict)) {
    fail('INVALID_RESULT', 'drift verdict must be fresh or drifted', { verdict: result.verdict });
  }
  if (!Array.isArray(result.moved)) fail('INVALID_RESULT', 'drift moved findings must be an array');
  const findingIds = driftFindingIds(result.moved);
  if (result.verdict === 'fresh' && result.moved.length) {
    fail('INVALID_RESULT', 'fresh drift verdict cannot contain moved findings');
  }
  const candidates = arrayOfText(result.reuse_candidates, 'reuse_candidates');
  const evidence = arrayOfText(result.evidence, 'evidence');
  return {
    verdict: result.verdict,
    moved_count: result.moved.length,
    finding_ids: findingIds,
    reuse_candidates_count: candidates.length,
    evidence_count: evidence.length,
    summary: roleText(
      result.summary === undefined
        ? `${result.verdict}: ${result.moved.length} moved finding(s), ${candidates.length} reuse candidate(s)`
        : result.summary,
      'drift summary',
    ),
  };
}

// @contract: the Codex host admits a drift result only when this same check would let seal accept it.
function validateDriftResult(result, ticket, receipt) {
  return driftResultData(result, { ticket, trusted: { receipt, dispatchId: receipt && receipt.dispatch_id } });
}

function sanitizedRoleResult(result, trusted) {
  assertAgentReceiptIsNotForged(result, trusted);
  const safe = { ...result };
  for (const field of [
    'receipt', 'application_receipt', 'applicationReceipt',
    'applicationEvidence', 'application_evidence',
  ]) delete safe[field];
  delete safe.recorded;
  return safe;
}

function judgmentEvidenceName(role, phase) {
  const name = JUDGMENT_EVIDENCE_NAMES[role];
  if (!name) fail('INVALID_ARTIFACT', `no complete evidence path is registered for ${role}`);
  if (role === 'integrator') {
    if (typeof phase !== 'string' || phase.trim() === '') {
      fail('MISSING_JUDGMENT_CONTEXT', 'integrator evidence path requires the phase name');
    }
    const phaseName = compactIdentity(phase, 'integration phase');
    if (phaseName === '.' || phaseName === '..'
        || phaseName !== path.basename(phaseName) || phaseName.includes('\\')) {
      fail('INVALID_ARTIFACT', 'integration phase must be one directory name', { phase: phaseName });
    }
    return path.join('.planning', 'phases', phaseName, name);
  }
  return name;
}

function judgmentEvidencePath(fsApi, worktree, role, requested, label, phase) {
  const expected = fixedPath(worktree, judgmentEvidenceName(role, phase), label);
  const candidate = requestedPathInWorktree(fsApi, worktree, requested, label);
  if (candidate !== expected) {
    fail('ARTIFACT_IDENTITY_MISMATCH', `${label} must use the prepared role-owned evidence path`, {
      expected,
      actual: candidate,
    });
  }
  return expected;
}

function requestedPathInWorktree(fsApi, worktree, requested, label) {
  if (!path.isAbsolute(requested)) return path.resolve(worktree, requested);
  // macOS commonly exposes temporary directories through a symlink such as
  // /var -> /private/var. Canonicalize the existing parent so an absolute
  // caller path cannot be rejected merely for spelling the same worktree
  // through that alias. The file itself may be absent; its parent must exist.
  const parent = safeRealpath(fsApi, path.dirname(requested), `${label} directory`);
  return path.join(parent, path.basename(requested));
}

function assertContainedRegularPath(fsApi, worktree, file, label) {
  contained(worktree, file, label);
  let stat;
  try {
    stat = fsApi.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    fail('ARTIFACT_PATH', `${label} could not be inspected: ${error.message}`, { path: file });
  }
  if (stat.isSymbolicLink()) fail('ARTIFACT_PATH_ESCAPE', `${label} may not be a symlink`, { path: file });
  const real = safeRealpath(fsApi, file, label);
  if (real !== file) fail('ARTIFACT_PATH_ESCAPE', `${label} resolves outside the worktree`, { path: file });
}

function compactIdentity(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || /[\s\u0000-\u001f\u007f]/.test(value)) {
    fail('INVALID_RESULT', `${label} must be a compact identity`);
  }
  return value;
}

function findingTicketProblem(value) {
  if (typeof value === 'string' && value.trim() !== '' && !/[\s\u0000-\u001f\u007f]/.test(value)) return null;
  if (Array.isArray(value)) return 'an array';
  if (object(value)) return 'an object';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'boolean') return 'a boolean';
  return 'an empty or multi-word string';
}

function findingText(finding, keys, label) {
  let selected;
  for (const key of keys) {
    if (finding[key] === undefined) continue;
    const value = roleText(finding[key], `${label} (${key})`);
    if (selected !== undefined && selected !== value) {
      fail('JUDGMENT_IDENTITY_MISMATCH', `${label} has conflicting aliases`);
    }
    selected = value;
  }
  if (selected !== undefined) return selected;
  fail('INCOMPLETE_FINDING', `${label} is required in complete judgment evidence`);
}

function compactAlias(source, keys, label) {
  let selected;
  for (const key of keys) {
    if (source[key] === undefined) continue;
    const value = compactIdentity(source[key], `${label} (${key})`);
    if (selected !== undefined && selected !== value) {
      fail('JUDGMENT_IDENTITY_MISMATCH', `${label} has conflicting aliases`);
    }
    selected = value;
  }
  if (selected !== undefined) return selected;
  fail('INVALID_RESULT', `${label} is required`);
}

function findingLine(finding, label) {
  if (finding.line !== undefined) {
    if (!Number.isInteger(finding.line) || finding.line < 1) {
      fail('INCOMPLETE_FINDING', `${label}.line must be a positive integer`);
    }
    return finding.line;
  }
  return findingText(finding, ['hunk', 'location'], `${label}.line or hunk`);
}

function validateFixTicket(finding, index, role) {
  if (!object(finding.fix_ticket)) {
    fail('INCOMPLETE_FINDING', `${role} finding ${index}.fix_ticket is required; remedy: put the proposed `
      + 'ticket {title, scope, files, depends_on, decision (optional)} in fix_ticket');
  }
  const fixTicket = finding.fix_ticket;
  roleText(fixTicket.title, `${role} finding ${index}.fix_ticket.title`);
  roleText(fixTicket.scope, `${role} finding ${index}.fix_ticket.scope`);
  if (!Array.isArray(fixTicket.files) || fixTicket.files.length === 0) {
    fail('INCOMPLETE_FINDING', `${role} finding ${index}.fix_ticket.files must be a non-empty array`);
  }
  for (const [fileIndex, file] of fixTicket.files.entries()) {
    roleText(file, `${role} finding ${index}.fix_ticket.files[${fileIndex}]`);
  }
  if (fixTicket.depends_on !== undefined) {
    if (!Array.isArray(fixTicket.depends_on)) {
      fail('INCOMPLETE_FINDING', `${role} finding ${index}.fix_ticket.depends_on must be an array`);
    }
    for (const [dependIndex, depend] of fixTicket.depends_on.entries()) {
      compactIdentity(depend, `${role} finding ${index}.fix_ticket.depends_on[${dependIndex}]`);
    }
  }
  const core = require('./code-review-core.cjs');
  if (fixTicket.decision !== undefined && core.fixDecision(fixTicket.decision) === null) {
    fail('INCOMPLETE_FINDING', `${role} finding ${index}.fix_ticket.decision must be exactly {touches, changes}: touches at most `
      + `${core.FIX_DECISION_TOUCHES} entries of exactly {adr: "ADR-<n>", label: "<LETTERS>-<n>"}, changes one of `
      + `${core.FIX_DECISION_CHANGES.join(', ')}; remedy: correct decision or omit it`);
  }
}

function criterionRef(value, keys) {
  return object(value) && stable(Object.keys(value).sort()) === stable(keys)
    && typeof value.ticket === 'string' && value.ticket.length > 0 && Number.isSafeInteger(value.index) && value.index >= 1;
}

// @contract: sealed criterion verdicts and gaps carry only host keys within the core bounds.
function codeReviewCriteria({ criteria, criteria_gaps: gaps }) {
  const core = require('./code-review-core.cjs');
  const lineBound = entry => typeof entry.line_text === 'string' && bytes(entry.line_text) <= 1024;
  const verdict = entry => criterionRef(entry, ['evidence', 'index', 'line_text', 'ticket', 'verdict']) && lineBound(entry)
    && ['met', 'not met', 'not verifiable'].includes(entry.verdict)
    && typeof entry.evidence === 'string' && bytes(entry.evidence) <= core.CRITERION_EVIDENCE_BYTES;
  const gap = entry => criterionRef(entry, ['index', 'line_text', 'ticket']) && lineBound(entry);
  const list = (value, valid) => Array.isArray(value) && value.length <= core.CRITERIA_MAX && value.every(valid);
  if (criteria !== undefined && !list(criteria, verdict)) fail('INVALID_RESULT', 'invalid code-review criteria');
  if (gaps !== undefined && !(object(gaps) && stable(Object.keys(gaps).sort()) === stable(['listed', 'missing'])
      && Number.isSafeInteger(gaps.listed) && gaps.listed >= 1 && list(gaps.missing, gap)))
    fail('INVALID_RESULT', 'invalid code-review criteria_gaps');
  return { ...(criteria !== undefined ? { criteria } : {}), ...(gaps !== undefined ? { criteria_gaps: gaps } : {}) };
}

function completeCodeReviewFinding(finding, index, id) {
  const core = require('./code-review-core.cjs');
  const text = (value, label, maximum = 1024) => {
    if (typeof value !== 'string' || !value.trim() || bytes(value) > maximum)
      fail('INCOMPLETE_FINDING', `${label} must be non-empty and at most ${maximum} bytes`);
  };
  text(id, 'code-review finding id', 128);
  text(finding.summary, 'code-review finding summary');
  if (!['BLOCKER', 'WARNING'].includes(finding.severity)) fail('INCOMPLETE_FINDING', 'sealed code-review severity must be BLOCKER or WARNING');
  if (finding.rule !== undefined && (typeof finding.rule !== 'string' || finding.rule.length > 64
      || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(finding.rule))) fail('INCOMPLETE_FINDING', 'code-review rule must be a bounded kebab label');
  if (!Object.hasOwn(finding, 'path') || !Object.hasOwn(finding, 'line')
      || (finding.path !== null && core.normalizeCitedPath(finding.path) !== finding.path)
      || (finding.line !== null && (!Number.isSafeInteger(finding.line) || finding.line < 1)))
    fail('INCOMPLETE_FINDING', 'code-review citation requires path and line, or null when missing');
  if (!['new', 'prior'].includes(finding.classification) || !['resolved', 'unmatched', 'missing'].includes(finding.citation))
    fail('INCOMPLETE_FINDING', 'code-review finding classification or citation is invalid');
  if (finding.classification === 'prior' && (typeof finding.ref !== 'string' || !/^P-\d{2,3}$/.test(finding.ref)))
    fail('INCOMPLETE_FINDING', 'prior code-review finding needs its carried ref');
  if (finding.citation === 'resolved') {
    if (!finding.path || !finding.line || !/^[a-f0-9]{64}$/.test(finding.identity || '')
        || !Number.isSafeInteger(finding.occurrence) || finding.occurrence < 1)
      fail('INCOMPLETE_FINDING', 'resolved code-review citation needs identity, path, line and occurrence');
    text(finding.line_text, 'code-review cited source line');
  } else if (finding.identity !== null || finding.line_text !== null || finding.occurrence !== null)
    fail('INCOMPLETE_FINDING', 'unresolved code-review citation cannot carry an identity, text or occurrence');
  if (finding.suppressed !== undefined && typeof finding.suppressed !== 'boolean') fail('INCOMPLETE_FINDING', 'suppressed must be boolean');
  const suppressed = finding.suppressed === true;
  if (suppressed && finding.classification !== 'prior') fail('INCOMPLETE_FINDING', 'only a prior finding can be suppressed');
  if (finding.disagreement_identity !== undefined && (finding.classification !== 'prior' || typeof finding.disagreement_identity !== 'string'
      || !/^[a-f0-9]{64}$/.test(finding.disagreement_identity)))
    fail('INCOMPLETE_FINDING', 'a retained disagreement identity requires a prior finding and a SHA-256 digest');
  if (finding.severity === 'BLOCKER') {
    if (!(finding.blocking === true && !suppressed) && !(finding.blocking === false && suppressed))
      fail('INCOMPLETE_FINDING', 'a BLOCKER blocks unless held by a recorded disagreement');
    if (!finding.path || !finding.line) fail('INCOMPLETE_FINDING', 'a BLOCKER needs path and positive line');
    text(finding.failure_scenario, 'code-review failure scenario');
    const fix = finding.fix_ticket;
    if (!object(fix) || typeof fix.title !== 'string' || bytes(fix.title) > 1024
        || typeof fix.scope !== 'string' || bytes(fix.scope) > 1024
        || !Array.isArray(fix.files) || fix.files.length > 128
        || fix.files.some(file => typeof file !== 'string' || bytes(file) > 1024)
        || (fix.depends_on !== undefined && (!Array.isArray(fix.depends_on) || fix.depends_on.length > 128
          || fix.depends_on.some(depend => typeof depend !== 'string' || bytes(depend) > 1024))))
      fail('INCOMPLETE_FINDING', 'code-review fix_ticket exceeds its field bounds');
    validateFixTicket(finding, index, 'code-review');
  } else {
    if (finding.blocking !== false) fail('INCOMPLETE_FINDING', 'a WARNING cannot block');
    if (finding.fix_ticket !== undefined) fail('INCOMPLETE_FINDING', 'only a BLOCKER carries fix_ticket');
  }
  if (finding.failure_scenario !== undefined) text(finding.failure_scenario, 'code-review failure scenario');
  if (finding.criterion !== undefined && !criterionRef(finding.criterion, ['index', 'ticket']))
    fail('INCOMPLETE_FINDING', 'a code-review criterion must be exactly {ticket, index} with a positive integer index');
  return { ...finding, id, rule: finding.rule || 'unlabelled' };
}

function codeReviewManifestFields(source) {
  return { ...Object.fromEntries(['review_round', 'review_scope', 'review_completeness', 'contract_digest', 'reuse_key', 'prior_head',
    'dispositions_digest', 'disagreement_suppressed', 'citations_unresolved', 'partitions_total', 'partitions_not_reviewed']
    .map(key => [key, source[key]])), ...(source.review_extension ? { review_extension: source.review_extension } : {}),
  ...(source.review_slot !== undefined ? { review_slot: source.review_slot } : {}) };
}

function codeReviewPlanningContext(packet) {
  const context = packet.role_context;
  const paths = [...new Set(context.ticket_set.map(item => item.row?.plan))];
  const adr = new Set(Array.isArray(context.adr_refs) ? context.adr_refs.map(ref => ref?.path) : []);
  if (!Array.isArray(packet.required_refs)
      || new Set(packet.required_refs.map(ref => ref.path)).size !== packet.required_refs.length
      || packet.required_refs.some(ref => !paths.includes(ref.path) && !adr.has(ref.path))
      || paths.some(file => typeof file !== 'string' || !packet.required_refs.some(ref => ref.path === file)))
    fail('REVIEW_NATIVE_INVALID', 'original complete code-review planning inventory differs');
  return { planning_reference: context.planning_reference, selected_refs: paths.map(file => {
    const { path, sha256, bytes } = packet.required_refs.find(ref => ref.path === file);
    return { path, sha256, bytes };
  }) };
}

const HISTORICAL_CODE_REVIEW_REPLAY = Symbol('historical-code-review-replay');

function historicalCodeReviewRoot(worktree, original) {
  const packets = require('./context-packet.cjs');
  if (!object(original) || typeof original.directory !== 'string' || !Array.isArray(original.graph)
      || original.graph.length > 2 || !original.graph.length)
    fail('REVIEW_NATIVE_INVALID', 'original code-review planning association is required');
  const paths = new Set();
  for (const pin of [...original.graph, ...(original.config === null ? [] : [original.config])]) {
    if (!object(pin) || stable(Object.keys(pin).sort()) !== stable(['bytes', 'path', 'sha256'])
        || !['.planning/graph/tickets.json', '.planning/graph/delivery-state.json', '.planning/config.json'].includes(pin.path)
        || paths.has(pin.path) || !Number.isSafeInteger(pin.bytes) || pin.bytes < 0 || pin.bytes > 16 * 1024 * 1024
        || !/^[a-f0-9]{64}$/.test(pin.sha256 || ''))
      fail('REVIEW_NATIVE_INVALID', 'original code-review planning pins are invalid');
    paths.add(pin.path);
  }
  if (!original.graph.some(pin => pin.path === '.planning/graph/tickets.json')
      || original.graph.some(pin => !pin.path.startsWith('.planning/graph/'))
      || original.config !== null && original.config?.path !== '.planning/config.json')
    fail('REVIEW_NATIVE_INVALID', 'original code-review planning inventory differs');
  const current = packets.resolvePlanningReference({ worktree, graphDir: original.directory, repo: original.repo });
  if (stable({ ...current, graph: original.graph, config: original.config }) !== stable(original))
    fail('REVIEW_NATIVE_INVALID', 'original code-review physical planning association differs');
  return current.root;
}

// @security: an omitted plan is accepted only as the exact regular file its sealed reference pins.
function verifyOmittedPlanReference(root, ref, historical) {
  const label = `omitted plan ${ref.path}`, sealed = ref.content_ref;
  const file = typeof ref.path === 'string' && ref.path ? path.resolve(root, ref.path) : null;
  if (ref.content_omitted !== true || ref.content !== undefined || !object(sealed) || sealed.path !== ref.path
      || sealed.sha256 !== ref.sha256 || sealed.bytes !== ref.bytes || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0
      || !/^[a-f0-9]{64}$/.test(ref.sha256 || '') || !file || path.relative(root, file) !== ref.path
      || ref.path === '..' || ref.path.startsWith('..' + path.sep))
    fail('REVIEW_NATIVE_INVALID', `${label} reference differs from its sealed digest`);
  if (historical) return;
  if (digest(readImmutableFile(fs, file, label, ref.bytes, ref.bytes)) !== ref.sha256)
    fail('ARTIFACT_MUTATED', `${label} changed from its sealed digest`);
}

function currentCodeReviewContract() {
  return require('./code-review-core.cjs').contractDigest(digest(readImmutableFile(fs,
    path.join(__dirname, '../references/code-review.md'), 'code-review reference', 1024 * 1024)));
}

function codeReviewReplayState() {
  return { active: new Set(), memo: new Map(), catalogues: new Map(), records: 0 };
}

function codeReviewLineageCatalogues(identity, packet, fields, state) {
  const roots = new Set([identity.worktree, ...registeredPhaseWorktrees(identity.worktree), packet.canonical_root]);
  if (roots.size > 1000) fail('REVIEW_NATIVE_INVALID', 'original code-review lineage worktrees exceed their bound');
  const rows = [];
  for (const root of roots) {
    if (typeof root !== 'string' || fs.realpathSync(root) !== root)
      fail('REVIEW_NATIVE_INVALID', 'original code-review lineage worktree is not physical');
    const key = root + ':' + fields.repository + ':' + fields.phase;
    if (!state.catalogues.has(key)) {
      const records = (fs.existsSync(path.join(archiveAuthorityDirectory(root), 'catalogue.json'))
        ? Object.values(authorityState(root).payload.records) : []).filter(record => {
          if (record.receipt?.role !== 'code-review') return false;
          const subject = phaseSubjectFields(authenticatedRecordSubject(record));
          return subject?.repository === fields.repository && subject.phase === fields.phase;
        });
      state.records += records.length;
      if (state.records > 1000) fail('REVIEW_NATIVE_INVALID', 'original code-review lineage records exceed their bound');
      state.catalogues.set(key, records);
    }
    for (const record of state.catalogues.get(key)) rows.push({ worktree: root, record });
  }
  return rows;
}

function authenticateCarriedCodeReviewFindings({ trusted, identity, packet, prior, readSource, state }) {
  if (!prior.length) return;
  const core = require('./code-review-core.cjs'), context = packet.role_context;
  const fields = phaseSubjectFields(trusted.record.ticket);
  if (!fields || !context.prior_head || context.review_round < 2)
    fail('REVIEW_NATIVE_INVALID', 'original carried findings require a sealed predecessor');
  try { reviewGit(identity.worktree, ['merge-base', '--is-ancestor', context.prior_head, identity.head]); }
  catch { fail('REVIEW_NATIVE_INVALID', 'original carried predecessor is not reviewed ancestry'); }
  const rows = codeReviewLineageCatalogues(identity, packet, fields, state);
  const own = rows.find(row => row.record.dispatch_id === trusted.dispatchId)?.record;
  const disagreements = new Map();
  for (const finding of prior) {
    if (!finding.disagreement) continue;
    const key = finding.disagreement_identity;
    if (!key || disagreements.has(key)) fail('REVIEW_NATIVE_INVALID', 'original carried disagreement binding is invalid');
    disagreements.set(key, finding.disagreement);
  }
  const deltaDiff = reviewGit(identity.worktree, ['diff', '--no-ext-diff', '--no-textconv', '--unified=50',
    context.prior_head, identity.head, ...require('./development-artifacts.cjs').productPathspec()]);
  const matches = new Set();
  for (const { worktree, record } of rows) {
    if (record.receipt?.role !== 'code-review' || !record.review_current || record.dispatch_id === trusted.dispatchId) continue;
    const previous = phaseSubjectFields(authenticatedRecordSubject(record));
    if (!previous || previous.repository !== fields.repository || previous.phase !== fields.phase
        || previous.pr !== fields.pr || previous.head !== context.prior_head
        || own && !(record.sealed_at < own.sealed_at)) continue;
    const pin = record.pins.find(pin => pin.path === archiveRelative(record.dispatch_id, FINDINGS_NAME));
    if (!pin) continue;
    const original = JSON.parse(readPinnedArchiveFile(worktree, pin, 'original lineage findings'));
    if (original.review_round !== context.review_round - 1 || original.review_completeness !== 'complete') continue;
    const predecessor = authenticatedCodeReviewRecord(worktree, record, identity.repository.identity, state);
    if (!predecessor?.answer_authenticated) continue;
    const carried = core.carryPriorFindings({ priorFindings: predecessor, deltaDiff, readSource, disagreements });
    if (stable(JSON.parse(JSON.stringify(carried))) === stable(prior)) matches.add(record.dispatch_id);
  }
  if (matches.size !== 1) fail('REVIEW_NATIVE_INVALID', matches.size
    ? 'original carried source lineage is ambiguous' : 'original carried findings lack authenticated sealed source lineage');
}

function authenticateCodeReviewAnswer({ trusted, result, evidence, identity, retained }, replay, lineage = codeReviewReplayState()) {
  const core = require('./code-review-core.cjs'), packets = require('./context-packet.cjs');
  const retention = retained || currentReviewRetention(identity.worktree, trusted);
  const original = originalCurrentResponse(trusted, result, evidence, retention);
  const runtime = currentRuntimeEvidence(trusted), candidates = [];
  let prompt = null;
  if (trusted.receipt.runtime === 'claude') {
    if (retention?.native && stable(retention.native) !== stable(currentClaudeSemanticPin(trusted)))
      fail('REVIEW_NATIVE_INVALID', 'original code-review semantic pin differs from retained authority');
    candidates.push(originalInlinePacket(trusted).packet);
  } else {
    if (runtime.ticket !== trusted.record.ticket || runtime.worktree !== identity.worktree
        || runtime.dispatch_id !== undefined && runtime.dispatch_id !== trusted.dispatchId)
      fail('REVIEW_NATIVE_INVALID', 'original code-review runtime association differs');
    const raw = readImmutableFile(fs, retention.native.path, 'original code-review input', 128 * 1024 * 1024);
    if (raw.length !== retention.native.bytes || digest(raw) !== retention.native.sha256 || !raw.toString('utf8').endsWith('\n'))
      fail('REVIEW_NATIVE_INVALID', 'original code-review input changed or is incomplete');
    const inputs = raw.toString('utf8').split('\n').filter(Boolean).map(JSON.parse)
      .filter(row => row.type === 'response_item' && row.payload?.role === 'user')
      .map(row => row.payload.content?.map(block => block.text || '').join(''))
      .filter(text => text?.includes('launch_digest=' + runtime.code_review?.launch_digest));
    if (inputs.length !== 1) fail('REVIEW_NATIVE_REQUIRED', 'one original code-review launch input is required');
    prompt = inputs[0];
    for (const match of prompt.matchAll(/<AUTHENTICATED_CONTEXT_PACKET>\s*([\s\S]*?)\s*<\/AUTHENTICATED_CONTEXT_PACKET>/g))
      candidates.push(packets.decodeUniqueContent(JSON.parse(match[1])));
    if (candidates.length > 1) fail('REVIEW_NATIVE_INVALID', 'original code-review launch has multiple inline packets');
  }
  if (result.host_context?.original_packet !== undefined) {
    if (!object(result.host_context.original_packet)) fail('REVIEW_NATIVE_INVALID', 'retained original code-review packet is malformed');
    candidates.push(packets.decodeUniqueContent(result.host_context.original_packet));
  }
  if (!candidates.length || candidates.some(packet => stable(packet) !== stable(candidates[0])))
    fail('REVIEW_NATIVE_INVALID', 'original code-review packet representations disagree or are missing');
  const packet = candidates[0], context = packet.role_context, focused = context?.focused;
  const packetDigest = trusted.receipt.runtime === 'codex'
    ? digest(JSON.stringify(packets.encodeUniqueContent(packet))) : digest(stable(packet));
  const binding = { ...focused, context_digest: packetDigest };
  const expectedIdentity = { review_contract: core.CONTRACT_ID, repository: identity.repository.identity,
    id: trusted.record.ticket, pr: result.pr, head: identity.head, base_commit: identity.base_commit,
    merge_base: identity.merge_base, base_tree: identity.merge_base_tree, ticket_set_digest: require('./architecture-target.cjs').PHASE_SUBJECT.exec(trusted.record.ticket)?.[3] };
  if (stable(focused) !== stable(expectedIdentity) || packet.role !== 'code-review'
      || packet.subject !== trusted.record.ticket || packet.source_revision !== identity.head
      || packet.policy_hash !== trusted.receipt.policy_hash || context.integration_base?.commit !== identity.base_commit
      || stable(context.ticket_set) !== stable(result.ticket_set)
      || context.review_contract !== core.CONTRACT_ID || context.subject !== trusted.record.ticket)
    fail('REVIEW_NATIVE_INVALID', 'original code-review subject, source or membership differs');
  const planningRoot = replay === HISTORICAL_CODE_REVIEW_REPLAY
    ? historicalCodeReviewRoot(identity.worktree, context.planning_reference) : originalPacketRoot(identity.worktree, packet);
  if (!object(context.planning_reference) || packet.canonical_root !== planningRoot)
    fail('REVIEW_NATIVE_INVALID', 'original code-review planning association differs');
  for (const ref of packet.required_refs || []) {
    if (ref.content_omitted) verifyOmittedPlanReference(planningRoot, ref, replay === HISTORICAL_CODE_REVIEW_REPLAY);
    else if (typeof ref.content !== 'string' || Buffer.byteLength(ref.content) !== ref.bytes || digest(ref.content) !== ref.sha256)
      fail('REVIEW_NATIVE_INVALID', 'original code-review planning material differs');
  }
  const planningContext = codeReviewPlanningContext(packet);
  let referenceDigest;
  if (trusted.receipt.runtime === 'codex') {
    const launch = runtime.code_review;
    if (stable(launch) !== stable({ ...binding, launch_digest: original.launch_digest })
        || !/^[a-f0-9]{64}$/.test(launch.launch_digest || '') || !prompt.includes('launch_digest=' + launch.launch_digest))
      fail('REVIEW_NATIVE_INVALID', 'original code-review private launch differs');
    const ref = context.reference;
    const bytes = readImmutableFile(fs, path.join(__dirname, '..', 'references/code-review.md'), 'code-review instructions', 1024 * 1024);
    if (!object(ref) || ref.sha256 !== digest(bytes) || ref.bytes !== bytes.length || ref.content !== bytes.toString('utf8'))
      fail('REVIEW_NATIVE_INVALID', 'original code-review instructions differ');
    referenceDigest = ref.sha256;
  } else {
    const bytes = require('./claude-reference-content.cjs').loadClaudeReferenceContent('code-review');
    const reference = { sha256: digest(bytes), bytes: Buffer.byteLength(bytes) };
    if (stable(reference) !== stable(context.reference_digest)
        || original.launch_digest !== digest(stable({ packet_digest: packetDigest, reference_digest: reference })))
      fail('REVIEW_NATIVE_INVALID', 'original code-review reference or launch differs');
    referenceDigest = reference.sha256;
    if (original.host_context !== undefined) fail('REVIEW_NATIVE_INVALID', 'native code-review host context is reserved');
  }
  for (const [key, value] of Object.entries(binding))
    if (key !== 'ticket_set_digest' && original[key] !== value) fail('REVIEW_NATIVE_INVALID', 'original code-review answer differs from ' + key);
  if (original.head_tree !== undefined && original.head_tree !== identity.head_tree
      || original.merge_base_tree !== undefined && original.merge_base_tree !== identity.merge_base_tree)
    fail('REVIEW_NATIVE_INVALID', 'original code-review source trees differ');
  if (context.contract_digest !== core.contractDigest(referenceDigest)
      || !Object.hasOwn(context, 'dispositions_digest')
      || (context.dispositions_digest !== null && !/^[a-f0-9]{64}$/.test(context.dispositions_digest || '')))
    fail('REVIEW_NATIVE_INVALID', 'original code-review contract or dispositions association differs');
  const prior = context.normalization_inputs?.prior_findings
    ?? (Array.isArray(context.prior_findings) && context.prior_findings.length === 0 ? [] : null);
  if (!Array.isArray(prior) || prior.length > 128 || stable(context.prior_findings) !== stable(prior.map(
      ({ identity: _identity, stored_identity: _stored, disagreement_identity: _disagreement, ...finding }) => finding)))
    fail('REVIEW_NATIVE_REQUIRED', 'complete original code-review normalization inputs are required');
  const sourceReader = head => core.createSourceReader({ head, git: (args, maximum) =>
    execFileSync('git', ['-C', identity.worktree, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: maximum }) });
  const readSource = sourceReader(identity.head);
  for (const finding of prior) {
    const citation = core.resolveCitation({ path: finding.path, line: finding.line, quotedText: finding.line_text, readSource });
    if (finding.identity && (citation.identity !== finding.identity || citation.occurrence !== finding.occurrence))
      fail('REVIEW_NATIVE_INVALID', 'original carried citation differs from reviewed source');
  }
  authenticateCarriedCodeReviewFindings({ trusted, identity, packet, prior, readSource, state: lineage });
  const options = { round: context.review_round, scope: context.review_scope, priorFindings: prior, readSource,
    extension: context.review_extension ?? null, slot: context.review_slot, ...core.criterionOptions(context) };
  const parts = context.parts ?? [];
  if (parts.length) core.assertPathPartition(context.change_metadata.changes, parts);
  const normalized = core.normalizeFinal(withoutHostTicketSet(original), parts, options);
  const { evidence_markdown: markdown, host_context: _host, ...expected } = normalized;
  if (typeof markdown !== 'string' || !markdown.trim() || Buffer.byteLength(markdown) > ARCHIVE_MAX_BYTES
      || !Buffer.from(markdown).equals(evidence)) fail('REVIEW_NATIVE_INVALID', 'original code-review evidence differs');
  Object.assign(expected, { ticket_set: context.ticket_set, ticket_set_digest: focused.ticket_set_digest, prior_head: context.prior_head,
    contract_digest: context.contract_digest, dispositions_digest: context.dispositions_digest,
    reuse_key: core.reuseKey({ head: identity.head, baseCommit: identity.base_commit, contractDigest: context.contract_digest }) });
  if (trusted.receipt.runtime === 'codex') expected.host_context = { original_packet: packets.encodeUniqueContent(packet), ...planningContext };
  const { ticketSetDigest: aliasDigest, ...sealed } = result;
  if ((sealed.ticket_set_digest ?? aliasDigest ?? focused.ticket_set_digest) !== focused.ticket_set_digest
      || aliasDigest !== undefined && aliasDigest !== focused.ticket_set_digest)
    fail('REVIEW_NATIVE_INVALID', 'sealed code-review membership digest differs');
  sealed.ticket_set_digest = focused.ticket_set_digest;
  if (stable(JSON.parse(JSON.stringify(expected))) !== stable(JSON.parse(JSON.stringify(sealed))))
    fail('REVIEW_NATIVE_INVALID', 'sealed code-review result differs from original completed answer replay');
  if (!codeReviewCoverageRange(trusted, result, identity))
    fail('REVIEW_NATIVE_INVALID', 'original code-review material range differs from reviewed source');
  return Object.freeze({ schema: 'shipyard.current-review-contract.v2', role: 'code-review', contract: core.CONTRACT_ID,
    context_digest: packetDigest, launch_digest: original.launch_digest, answer_sha256: digest(stable(original)) });
}

function codeReviewCoverageRange(trusted, findings, identity) {
  const packets = require('./context-packet.cjs');
  const runtime = trusted.receipt.runtime_evidence;
  let packet;
  try {
    if (trusted.receipt.runtime === 'claude' && trusted.receipt.selection_evidence?.transcript) {
      packet = originalInlinePacket(trusted).packet;
    } else if (findings.host_context?.original_packet) {
      const encoded = findings.host_context.original_packet;
      if (digest(JSON.stringify(encoded)) !== runtime?.code_review?.context_digest
          || findings.context_digest !== runtime.code_review.context_digest)
        fail('ARCHIVE_AUTHORITY_INVALID', 'original coverage packet differs from authenticated launch');
      packet = packets.decodeUniqueContent(encoded);
    }
  } catch { return null; }
  if (!packet) return null;
  if (trusted.receipt.runtime === 'codex') {
    const expected = runtime?.code_review;
    if (!expected || expected.context_digest !== digest(JSON.stringify(packets.encodeUniqueContent(packet)))
        || expected.context_digest !== findings.context_digest || expected.head !== identity.head
        || expected.base_commit !== identity.base_commit || expected.id !== trusted.record.ticket)
      return null;
  }
  const context = packet.role_context, material = context?.exact_diff;
  const from = findings.review_scope === 'full' ? identity.merge_base : findings.prior_head;
  if (packet.role !== 'code-review' || packet.subject !== trusted.record.ticket
      || packet.source_revision !== identity.head || context?.integration_base?.commit !== identity.base_commit
      || (context?.focused && (context.focused.merge_base !== identity.merge_base
        || context.focused.head !== identity.head || context.focused.base_commit !== identity.base_commit))
      || (context.review_scope !== undefined && context.review_scope !== findings.review_scope)
      || (context.review_round !== undefined && context.review_round !== findings.review_round)
      || (context.review_slot !== undefined && context.review_slot !== findings.review_slot)
      || (context.prior_head !== undefined && context.prior_head !== findings.prior_head)
      || ((material?.from ?? material?.base) !== undefined && (material.from ?? material.base) !== from)
      || ((material?.to ?? material?.head) !== undefined && (material.to ?? material.head) !== identity.head)) return null;
  for (const [key, flag] of [['name_status', '--name-status'], ['numstat', '--numstat']]) {
    const declared = context.change_metadata?.[key];
    if (declared !== undefined && (typeof declared !== 'string' || declared.trimEnd() !== reviewGit(identity.worktree,
      ['diff', flag, '-z', '--find-renames', from, identity.head,
        ...require('./development-artifacts.cjs').productPathspec()]))) return null;
  }
  return { from, to: identity.head, merge_base: identity.merge_base };
}

function assertCodeReviewLineage(data, identity, trusted, findings) {
  if (data.role !== 'code-review' || data.verdict !== 'pass') return;
  const fields = require('./architecture-target.cjs').parseSubject('architecture-review', data.subject);
  const history = priorCodeReviewVerdicts({ worktreePath: identity.worktree, repository: identity.repository.identity, phaseDir: fields.phase });
  const original = history.find(entry => entry.dispatch_id === trusted.dispatchId);
  const prior = history.filter(entry => entry.dispatch_id !== trusted.dispatchId);
  const verdict = { ...data, head: identity.head, sealed_at: original?.sealed_at,
    coverage_range: codeReviewCoverageRange(trusted, findings, identity) };
  if (!require('./code-review-core.cjs').coverageComplete({ verdict, priorVerdicts: prior,
    mergeBase: identity.merge_base, isAncestor: (a, b) => {
      try { reviewGit(identity.worktree, ['merge-base', '--is-ancestor', a, b]); return true; }
      catch (error) { if (error.status === 1) return false; throw error; }
    } })) fail('JUDGMENT_OUTCOME_MISMATCH', 'a pass requires authenticated complete current material coverage');
}

function codeReviewResultData(result, metadata, input, identity, ticketSet) {
  const core = require('./code-review-core.cjs');
  if (result.id !== metadata.ticket || result.pr !== roleNumber(input.pr ?? input.prNumber, 'code-review PR'))
    fail('ARTIFACT_IDENTITY_MISMATCH', 'code-review result differs from the authenticated subject or PR');
  const subject = judgmentSubject('code-review', metadata, identity, input, ticketSet, result.pr);
  const findings = completeFindingIndex(result, 'code-review');
  if (!core.VERDICTS.includes(result.verdict) || !['complete', 'incomplete'].includes(result.review_completeness))
    fail('INVALID_RESULT', 'invalid code-review verdict or completeness');
  for (const key of ['limitations', 'unresolved_sources']) {
    if (!Array.isArray(result[key]) || result[key].length > 128
        || result[key].some(value => typeof value !== 'string' || !value.trim() || bytes(value) > 1024))
      fail('INVALID_RESULT', `${key} must contain at most 128 bounded strings`);
  }
  if ((result.review_completeness === 'complete' && (result.limitations.length || result.unresolved_sources.length))
      || (result.verdict === 'pass' && (findings.blocking_count !== 0 || result.review_completeness !== 'complete'))
      || (result.verdict === 'needs-fix' && (findings.blocking_count === 0 || result.review_completeness !== 'complete'))
      || (result.verdict === 'incomplete' && result.review_completeness !== 'incomplete'))
    fail('JUDGMENT_OUTCOME_MISMATCH', 'code-review verdict differs from completeness and findings');
  if (!Number.isSafeInteger(result.review_round) || result.review_round < 1 || result.review_round > core.LINEAGE_BOUND
      || !['full', 'delta'].includes(result.review_scope)
      || (result.prior_head !== null && !/^[a-f0-9]{40}$/.test(result.prior_head || ''))
      || (result.review_scope === 'delta' && result.prior_head === null))
    fail('INVALID_RESULT', 'invalid code-review round, scope or prior_head');
  const slot = result.review_slot;
  if (slot !== undefined && slot !== null
      && !(Number.isSafeInteger(slot) && slot >= 1 && slot <= core.ROUND_CEILING && slot <= result.review_round))
    fail('INVALID_RESULT', 'invalid review slot');
  core.validateReviewExtension(result.review_extension, slot === undefined ? result.review_round : slot);
  if (!/^[a-f0-9]{64}$/.test(result.contract_digest || '')
      || result.reuse_key !== core.reuseKey({ head: identity.head, baseCommit: identity.base_commit, contractDigest: result.contract_digest })
      || (result.dispositions_digest !== null && !/^[a-f0-9]{64}$/.test(result.dispositions_digest || '')))
    fail('JUDGMENT_IDENTITY_MISMATCH', 'code-review contract, reuse key or dispositions digest is invalid');
  for (const key of ['disagreement_suppressed', 'citations_unresolved'])
    if (!Number.isSafeInteger(result[key]) || result[key] < 0 || result[key] > 128) fail('INVALID_RESULT', `invalid ${key}`);
  if (!Array.isArray(result.dispositions) || result.dispositions.length > 128) fail('INVALID_RESULT', 'code-review dispositions must be a bounded list');
  const refs = new Set();
  for (const entry of result.dispositions) {
    if (!object(entry) || !/^P-\d{2,3}$/.test(entry.ref || '') || refs.has(entry.ref)
        || !['resolved', 'unresolved', 'disputed'].includes(entry.disposition)
        || !['reviewer', 'recorded_disagreement'].includes(entry.source)
        || (entry.source === 'recorded_disagreement' && entry.disposition !== 'disputed')
        || (entry.disposition !== 'resolved' && (typeof entry.justification !== 'string' || !entry.justification.trim()))
        || (entry.justification !== undefined && (typeof entry.justification !== 'string' || bytes(entry.justification) > 1024)))
      fail('JUDGMENT_OUTCOME_MISMATCH', 'invalid sealed code-review disposition');
    refs.add(entry.ref);
  }
  const suppressed = findings.findings.filter(finding => finding.suppressed);
  const disagreementIdentities = findings.findings.map(finding => finding.disagreement_identity).filter(Boolean);
  if (new Set(disagreementIdentities).size !== disagreementIdentities.length)
    fail('JUDGMENT_OUTCOME_MISMATCH', 'retained disagreement identities must name unique findings');
  if (suppressed.length !== result.disagreement_suppressed || suppressed.some(finding => !result.dispositions.some(entry =>
    entry.ref === finding.ref && entry.source === 'recorded_disagreement' && entry.disposition === 'disputed')))
    fail('JUDGMENT_OUTCOME_MISMATCH', 'suppressed findings require their recorded disagreement dispositions');
  const coverage = result.coverage === undefined ? [] : result.coverage;
  if (!Array.isArray(coverage) || coverage.length > require('./codex-arch-review-context.cjs').FILE_LIMITS.assets || coverage.some(entry => !object(entry)
      || !['reviewed', 'not-reviewed'].includes(entry.status))) fail('INVALID_RESULT', 'code-review coverage must be a validated partition list');
  const notReviewed = coverage.filter(entry => entry.status !== 'reviewed').length;
  if (notReviewed && result.review_completeness !== 'incomplete') fail('JUDGMENT_OUTCOME_MISMATCH', 'unreviewed partitions require incomplete');
  const reviewed = { ...reviewedIdentity(result, 'code-review', identity, input), ticket_set_digest: ticketSet.digest };
  return { role: 'code-review', subject, pr: result.pr, verdict: result.verdict, outcome: result.verdict,
    summary: roleText(result.summary || result.verdict, 'code-review summary'), ...findings, reviewed,
    ticket_set_digest: ticketSet.digest, dispositions: result.dispositions, ...codeReviewManifestFields(result),
    ...codeReviewCriteria(result), partitions_total: coverage.length, partitions_not_reviewed: notReviewed };
}

function authenticatedCodeReviewRecord(worktree, record, repository, lineage = codeReviewReplayState()) {
  const key = worktree + ':' + record.dispatch_id;
  if (lineage.active.has(record.dispatch_id) || lineage.active.size >= require('./code-review-core.cjs').LINEAGE_BOUND)
    fail('REVIEW_NATIVE_INVALID', 'original code-review source lineage is cyclic or exceeds its bound');
  if (lineage.memo.has(key)) return lineage.memo.get(key);
  lineage.active.add(record.dispatch_id);
  try {
    const reviewed = replayCodeReviewRecord(worktree, record, repository, lineage);
    lineage.memo.set(key, reviewed);
    return reviewed;
  } finally { lineage.active.delete(record.dispatch_id); }
}

function replayCodeReviewRecord(worktree, record, repository, lineage) {
  const subject = authenticatedRecordSubject(record);
  const fields = phaseSubjectFields(subject);
  if (!fields || fields.repository !== repository) return null;
  const trusted = trustedRecord({ dispatchId: record.dispatch_id, boundaryStore: record.receipt_store });
  if (stable(trusted.receipt) !== stable(record.receipt) || reconciledRecordTicket(trusted) !== subject)
    fail('ARCHIVE_AUTHORITY_INVALID', 'original code-review receipt or subject differs');
  const verification = archiveVerification();
  const selected = selectedArchiveRecord({ identity: { repository }, verification }, {
    worktree, dispatch_id: record.dispatch_id, ticket: subject, receipt: record.receipt, pins: record.pins,
  }, trusted);
  verification.finish();
  const manifestFile = selected.files.find(file => file.path.endsWith('/' + MANIFEST_NAME));
  const manifest = JSON.parse(manifestFile.content);
  // @contract: a verdict of another contract or without current review authority is skipped, so the review is owed.
  if (manifest.contract_digest !== currentCodeReviewContract() || !manifest.current_review || !record.review_current) return null;
  const findingFile = selected.files.find(file => file.path === manifest.files.findings.path);
  const evidence = selected.files.find(file => file.path === manifest.files.evidence.path);
  const findings = JSON.parse(findingFile.content);
  if (manifest.role !== 'code-review' || manifest.artifact_kind !== 'judgment'
      || manifest.subject !== subject || manifest.boundary_subject !== subject
      || manifest.repository_identity !== fields.repository || manifest.ticket_set_digest !== fields.tickets
      || manifest.pr !== Number(fields.pr) || manifest.head !== fields.head || manifest.base_commit !== fields.base)
    fail('ARCHIVE_AUTHORITY_INVALID', 'code-review manifest subject differs');
  const mergeBase = reviewGit(worktree, ['merge-base', manifest.base_commit, manifest.head]);
  if (manifest.merge_base !== mergeBase || manifest.merge_base_tree !== reviewGit(worktree, ['rev-parse', mergeBase + '^{tree}']))
    fail('ARCHIVE_AUTHORITY_INVALID', 'code-review merge-base differs');
  const identity = { worktree, repository: { root: manifest.repository_realpath, identity: repository },
    head: manifest.head, head_tree: manifest.head_tree, base: manifest.base, base_commit: manifest.base_commit,
    base_tree: manifest.base_tree, merge_base: mergeBase, merge_base_tree: manifest.merge_base_tree };
  const metadata = { ...trustedMetadata({ role: 'code-review' }, trusted, identity), trusted };
  AUTHENTICATED_CODE_REVIEW_MEMBERSHIP.set(metadata, fields.tickets);
  const data = judgmentResultData(findings, metadata, { pr: manifest.pr, ticketSet: findings.ticket_set,
    ticketSetDigest: manifest.ticket_set_digest }, identity);
  if (stable(manifest.reviewed) !== stable(data.reviewed)
      || stable(codeReviewManifestFields(manifest)) !== stable(codeReviewManifestFields(data))
      || stable(manifest.envelope) !== stable(judgmentEnvelope(data, {
        evidence: { relative: evidence.path, content: Buffer.from(evidence.content) },
        findings: { relative: findingFile.path, content: Buffer.from(findingFile.content) } })))
    fail('ARCHIVE_AUTHORITY_INVALID', 'code-review envelope differs from authenticated findings');
  if (typeof record.sealed_at !== 'string' || !Number.isFinite(Date.parse(record.sealed_at)))
    fail('ARCHIVE_AUTHORITY_INVALID', 'code-review seal time is missing');
  let answerAuthenticated = false;
  try {
    const replay = authenticateCodeReviewAnswer({ trusted, result: findings, evidence: Buffer.from(evidence.content),
      identity, retained: record.review_current }, HISTORICAL_CODE_REVIEW_REPLAY, lineage);
    answerAuthenticated = stable(replay) === stable(manifest.current_review);
  } catch {}
  return { ...data, answer_authenticated: answerAuthenticated,
    coverage_range: answerAuthenticated ? codeReviewCoverageRange(trusted, findings, identity) : null, head: manifest.head, base_commit: manifest.base_commit, prior_head: manifest.prior_head,
    sealed_at: record.sealed_at, artifact_ref: path.join(worktree, manifestFile.path), artifact_digest: manifestFile.sha256,
    dispatch_id: record.dispatch_id, subject, fields };
}

function priorCodeReviewVerdicts({ worktreePath, repository, phaseDir, graphDir }) {
  const root = fs.realpathSync(worktreePath);
  const candidates = new Set([root, ...registeredPhaseWorktrees(root)]);
  if (graphDir) candidates.add(fs.realpathSync(path.resolve(graphDir, '../..')));
  if (candidates.size > 1000) fail('ARCHIVE_AUTHORITY_INVALID', 'code-review worktrees exceed their bound');
  const records = [], seen = new Set(), lineage = codeReviewReplayState();
  for (const worktree of candidates) {
    if (!fs.existsSync(path.join(archiveAuthorityDirectory(worktree), 'catalogue.json'))) continue;
    for (const record of Object.values(authorityState(worktree).payload.records)) {
      if (record.receipt?.role !== 'code-review') continue;
      const fields = phaseSubjectFields(authenticatedRecordSubject(record));
      if (!fields || fields.phase !== phaseDir || fields.repository !== repository) continue;
      const reviewed = authenticatedCodeReviewRecord(worktree, record, repository, lineage);
      if (!reviewed || seen.has(record.dispatch_id)) continue;
      if (records.length >= 1000) fail('ARCHIVE_AUTHORITY_INVALID', 'code-review verdicts exceed their bound');
      seen.add(record.dispatch_id); records.push(reviewed);
    }
  }
  return records.sort((a,b) => a.sealed_at.localeCompare(b.sealed_at)).map(({ head, base_commit, verdict, review_completeness,
    review_round, review_scope, prior_head, blocking_count, findings, dispositions, disagreement_suppressed,
    citations_unresolved, partitions_not_reviewed, sealed_at, artifact_ref, artifact_digest, coverage_range, answer_authenticated, dispatch_id,
    review_slot, criteria, criteria_gaps }) => ({ head, base_commit, verdict,
    review_completeness, review_round, review_scope, prior_head, blocking_count, findings, dispositions,
    disagreement_suppressed, citations_unresolved, partitions_not_reviewed, sealed_at, artifact_ref, artifact_digest, coverage_range, answer_authenticated, dispatch_id,
    ...(review_slot !== undefined ? { review_slot } : {}), ...(criteria ? { criteria } : {}), ...(criteria_gaps ? { criteria_gaps } : {}) }));
}

function codeReviewPlanningReference({ worktree, graphDir, repo = null, phase, branch }) {
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'].some(key => process.env[key] !== undefined))
    fail('ARCHIVE_AUTHORITY_INVALID', 'ambient Git identity overrides are refused');
  const packets = require('./context-packet.cjs');
  const target = require('./architecture-target.cjs');
  const planning = packets.resolvePlanningReference({ worktree, graphDir, repo });
  if (planning.repository !== planning.planning_repository) {
    const config = require('./pipeline-config.cjs');
    const loaded = config.loadConfig(planning.root).config;
    const checkout = loaded.repos[repo];
    if (!checkout || !config.validateRepositoryDestination(checkout, {
      projectRoot: planning.root, subRepos: loaded.sub_repos }).valid)
      fail('ARCHIVE_AUTHORITY_INVALID', 'selected repository has no valid configured checkout');
    let ancestor = path.parse(checkout).root;
    for (const part of path.relative(ancestor, checkout).split(path.sep)) {
      ancestor = path.join(ancestor, part);
      const stat = fs.lstatSync(ancestor);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        fail('ARCHIVE_AUTHORITY_INVALID', 'configured checkout must contain only real directories');
    }
    if (reviewGit(checkout, ['rev-parse', '--show-toplevel']) !== checkout
        || target.repositoryIdentity(checkout) !== planning.repository)
      fail('ARCHIVE_AUTHORITY_INVALID', 'selected checkout differs from the reviewed repository');
    const graph = JSON.parse(readImmutableFile(fs, path.join(planning.directory, 'tickets.json'),
      'selected code-review graph', 8 * 1024 * 1024));
    const rows = target.phaseRows(graph, phase, repo);
    const match = require('./phase-code-review.cjs').matchEpicPullRequest({ graph,
      live: { headRefName: branch }, repo, phase });
    if (match.kind !== 'epic' || rows.some(([, row]) => row.epic !== branch
        || path.posix.basename(path.posix.dirname(row.plan || '')) !== match.phase_dir))
      fail('ARCHIVE_AUTHORITY_INVALID', 'selected phase and epic membership differ');
  }
  packets.authenticatedPlanningRoot(worktree, planning);
  return planning;
}

function currentCodeReviewVerdict({ worktreePath, pr, head, baseName, baseCommit, graphDir, headBranch, repo = null }) {
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'].some(key => process.env[key] !== undefined))
    fail('ARCHIVE_AUTHORITY_INVALID', 'ambient Git identity overrides are refused');
  const root = fs.realpathSync(worktreePath);
  const target = require('./architecture-target.cjs');
  const repository = target.repositoryIdentity(root);
  const branch = headBranch || reviewGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (reviewGit(root, ['rev-parse', 'HEAD']) !== head) return null;
  const cleanSource = (includeUntracked = false) => {
    try {
      reviewGit(root, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD',
        ...require('./development-artifacts.cjs').productPathspec()]);
      if (includeUntracked) {
        const stores = Object.values(authorityState(root).payload.records).map(record => record.receipt_store)
          .filter(store => typeof store === 'string' && path.isAbsolute(store));
        const untracked = reviewGit(root, ['ls-files', '--others', '--exclude-standard', '-z',
          ...require('./development-artifacts.cjs').productPathspec()]).split('\0').filter(Boolean);
        if (untracked.some(relative => !stores.some(store => path.resolve(root, relative).startsWith(store + path.sep))))
          return false;
      }
      return true;
    } catch { return false; }
  };
  if (!exactCurrentGitSubject(root, branch, head, baseName, baseCommit) || !cleanSource()) return null;
  const directory = graphDir || path.join(root, '.planning/graph');
  if (!fs.existsSync(directory)) return null;
  const packets = require('./context-packet.cjs');
  const originalPlanning = packets.resolvePlanningReference({ worktree: root, graphDir: directory, repo });
  const graph = JSON.parse(readImmutableFile(fs, path.join(directory, 'tickets.json'), 'current code-review graph', 8 * 1024 * 1024));
  const state = JSON.parse(readImmutableFile(fs, path.join(directory, 'delivery-state.json'), 'current code-review state', 8 * 1024 * 1024));
  const phases = new Set(Object.values(graph.tickets || {}).filter(row => row.epic === branch && (row.repo ?? null) === repo)
    .map(row => Number(String(row.phase).match(/^0*(\d+)/)?.[1])));
  if (phases.size !== 1) return null;
  const planning = codeReviewPlanningReference({ worktree: root, graphDir: directory, repo,
    phase: [...phases][0], branch });
  if (stable(planning) !== stable(originalPlanning))
    fail('ARCHIVE_AUTHORITY_INVALID', 'current planning association changed during lookup');
  const binding = target.phaseBinding({ graph, state: state.tickets || state, phase: [...phases][0], repository, repo, branch, pr, head, base: baseCommit });
  const core = require('./code-review-core.cjs');
  const contract = currentCodeReviewContract();
  let prior;
  try { prior = priorCodeReviewVerdicts({ worktreePath: root, repository, phaseDir: binding.phase, graphDir: directory }); }
  catch { return null; }
  let current = null, currentPlanning = null, currentDispositions;
  const checkDispositions = expected => {
    if (expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)))
      fail('ARCHIVE_AUTHORITY_INVALID', 'original dispositions digest is required');
    const sourceRoot = packets.authenticatedPlanningRoot(root, planning);
    const file = path.join(sourceRoot, '.planning/phases', binding.phase, 'code-review-disagreements.json');
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file))
      fail('ARCHIVE_AUTHORITY_INVALID', 'current dispositions directory contains a symlink');
    try { fs.lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT' && expected === null) return;
      throw error;
    }
    const bytes = readImmutableFile(fs, file, 'current code-review dispositions', 65536);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    JSON.parse(text);
    if (digest(bytes) !== expected)
      fail('ARCHIVE_AUTHORITY_INVALID', 'current dispositions differ from original input');
  };
  const checkPlanning = context => {
    if (!object(context) || stable(Object.keys(context).sort()) !== stable(['planning_reference', 'selected_refs']))
      fail('ARCHIVE_AUTHORITY_INVALID', 'original planning evidence is required');
    if (stable(context.planning_reference) !== stable(planning))
      fail('ARCHIVE_AUTHORITY_INVALID', 'sealed planning association differs from current selection');
    const sourceRoot = packets.authenticatedPlanningRoot(root, context.planning_reference);
    const refs = context.selected_refs;
    const plans = new Set(binding.rows.map(item => item.row.plan));
    if (!Array.isArray(refs) || refs.length !== plans.size)
      fail('ARCHIVE_AUTHORITY_INVALID', 'complete original planning pins are required');
    const seen = new Set();
    for (const pin of refs) {
      if (!object(pin) || stable(Object.keys(pin).sort()) !== stable(['bytes', 'path', 'sha256'])
          || !plans.has(pin.path) || seen.has(pin.path))
        fail('ARCHIVE_AUTHORITY_INVALID', 'original planning pin inventory differs from selected plans');
      seen.add(pin.path);
      readPinnedArchiveFile(sourceRoot, pin, 'current code-review planning source');
    }
  };
  for (const verdict of prior) {
    if (verdict.head !== head || verdict.base_commit !== baseCommit) continue;
    if (!verdict.answer_authenticated) { current = null; currentPlanning = null; continue; }
    const manifestBytes = readImmutableFile(fs, verdict.artifact_ref, 'code-review manifest', ARCHIVE_MAX_BYTES);
    if (digest(manifestBytes) !== verdict.artifact_digest) fail('ARCHIVE_AUTHORITY_INVALID', 'code-review manifest changed during lookup');
    const manifest = JSON.parse(manifestBytes);
    if (manifest.subject !== binding.subject || manifest.ticket_set_digest !== binding.membership
        || manifest.contract_digest !== contract || manifest.reuse_key !== core.reuseKey({ head, baseCommit, contractDigest: contract })) continue;
    const findingBytes = readPinnedArchiveFile(manifest.worktree_realpath, manifest.files.findings, 'current code-review findings');
    const findings = JSON.parse(findingBytes);
    let selectedPlanning = findings.host_context && Object.fromEntries(Object.entries(findings.host_context).filter(([key]) => key !== 'original_packet'));
    const record = authorityState(manifest.worktree_realpath).payload.records[manifest.producer_dispatch];
    const trusted = trustedRecord({ dispatchId: record.dispatch_id, boundaryStore: record.receipt_store });
    let originalPacket;
    if (trusted.receipt.runtime === 'claude' && trusted.receipt.selection_evidence?.transcript)
      originalPacket = originalInlinePacket(trusted).packet;
    if (!originalPacket && findings.host_context?.original_packet) {
      const encoded = findings.host_context.original_packet;
      if (digest(JSON.stringify(encoded)) !== trusted.receipt.runtime_evidence?.code_review?.context_digest
          || findings.context_digest !== trusted.receipt.runtime_evidence?.code_review?.context_digest)
        fail('ARCHIVE_AUTHORITY_INVALID', 'retained original packet differs from authenticated launch');
      originalPacket = packets.decodeUniqueContent(encoded);
    }
    if (originalPacket) {
      if (trusted.receipt.runtime === 'codex') {
        const originalDigest = digest(JSON.stringify(packets.encodeUniqueContent(originalPacket)));
        const originalBinding = trusted.receipt.runtime_evidence?.code_review;
        if (!originalBinding || originalBinding.context_digest !== originalDigest
            || findings.context_digest !== originalDigest || originalBinding.repository !== repository
            || originalBinding.id !== manifest.subject || originalBinding.head !== head
            || originalBinding.base_commit !== baseCommit || originalBinding.ticket_set_digest !== binding.membership)
          fail('ARCHIVE_AUTHORITY_INVALID', 'original packet differs from authenticated launch');
      }
      if (trusted.record.ticket !== manifest.subject || trusted.receipt.role !== 'code-review'
          || originalPacket.role !== 'code-review' || originalPacket.subject !== manifest.subject
          || originalPacket.source_revision !== head || originalPacket.canonical_root !== planning.root
          || originalPacket.role_context?.integration_base?.commit !== baseCommit
          || stable(originalPacket.role_context?.ticket_set) !== stable(binding.ticketSet))
        fail('ARCHIVE_AUTHORITY_INVALID', 'original planning packet differs from selected subject');
      if (!originalPacket.role_context?.planning_reference) { current = null; currentPlanning = null; continue; }
      const originalContext = codeReviewPlanningContext(originalPacket);
      if ((selectedPlanning !== undefined || trusted.receipt.runtime === 'codex')
          && stable(originalContext) !== stable(selectedPlanning)) {
        current = null; currentPlanning = null; continue;
      }
      selectedPlanning = originalContext;
    }
    if (findings.host_context?.original_packet) {
      const retainedPacket = packets.decodeUniqueContent(findings.host_context.original_packet);
      const retainedPlanning = codeReviewPlanningContext(retainedPacket);
      if (originalPacket && stable(retainedPacket) !== stable(originalPacket)) {
        current = null; currentPlanning = null; continue;
      }
      if (stable(retainedPlanning) !== stable(selectedPlanning)) { current = null; currentPlanning = null; continue; }
    }
    const expectedDispositions = manifest.dispositions_digest;
    if (originalPacket?.role_context && Object.hasOwn(originalPacket.role_context, 'dispositions_digest')
        && originalPacket.role_context.dispositions_digest !== expectedDispositions) {
      current = null; currentPlanning = null; continue;
    }
    try { checkPlanning(selectedPlanning); checkDispositions(expectedDispositions); } catch { current = null; currentPlanning = null; continue; }
    if (verdict.review_completeness === 'complete' && !core.coverageComplete({ verdict, priorVerdicts: prior,
      mergeBase: manifest.merge_base, isAncestor: (a, b) => {
        try { reviewGit(root, ['merge-base', '--is-ancestor', a, b]); return true; }
        catch (error) { if (error.status === 1) return false; throw error; }
      } })) { current = null; currentPlanning = null; continue; }
    currentPlanning = selectedPlanning;
    currentDispositions = expectedDispositions;
    current = { authenticated: true, verdict: verdict.verdict, blocking_count: verdict.blocking_count,
      review_completeness: verdict.review_completeness, round: verdict.review_round, scope: verdict.review_scope,
      slot: Object.hasOwn(verdict, 'review_slot') ? verdict.review_slot : verdict.review_round,
      prior_head: verdict.prior_head, extension: manifest.review_extension ?? null, head, base_commit: baseCommit, subject: binding.subject, dispatch_id: manifest.producer_dispatch,
      artifact_ref: verdict.artifact_ref, artifact_digest: verdict.artifact_digest, findings: verdict.findings,
      disagreement_suppressed: verdict.disagreement_suppressed, citations_unresolved: verdict.citations_unresolved,
      partitions_not_reviewed: verdict.partitions_not_reviewed, ...(verdict.criteria ? { criteria: verdict.criteria } : {}),
      ...(verdict.criteria_gaps ? { criteria_gaps: verdict.criteria_gaps } : {}) };
  }
  packets.authenticatedPlanningRoot(root, planning);
  if (current) {
    try { checkPlanning(currentPlanning); checkDispositions(currentDispositions); } catch { return null; }
  }
  return cleanSource(true) && reviewGit(root, ['rev-parse', 'HEAD']) === head && exactCurrentGitSubject(root, branch, head, baseName, baseCommit) ? current : null;
}

function completeFinding(finding, index, role) {
  if (!object(finding)) fail('INCOMPLETE_FINDING', `${role} finding ${index} must be an object`);
  const id = role === 'code-review' ? finding.id : compactAlias(finding, ['id', 'finding_id', 'decision_id'], `${role} finding ${index} id`);
  if (role === 'code-review') return completeCodeReviewFinding(finding, index, id);
  const rawType = compactAlias(finding, ['type', 'kind'], `${role} finding ${index} type`);
  const type = rawType.toLowerCase().replace(/_/g, '-');
  const blocking = finding.blocking === undefined ? true : finding.blocking;
  if (typeof blocking !== 'boolean') fail('INCOMPLETE_FINDING', `${role} finding ${index}.blocking must be boolean`);

  if (finding.ticket !== undefined && finding.ticket !== null) {
    const problem = findingTicketProblem(finding.ticket);
    if (problem) {
      fail('INVALID_RESULT', `${role} finding ${index}.ticket is ${problem}; remedy: set ticket to the affected `
        + 'ticket id string, or null for a phase-level finding, and put a proposed fix ticket in fix_ticket '
        + '{title, scope, files, depends_on}');
    }
  }
  if (role === 'arch-review' && type === 'adr-outdated' && finding.fix_ticket !== undefined) {
    fail('INVALID_RESULT', `${role} finding ${index}.fix_ticket is not valid on an adr-outdated finding; `
      + 'remedy: an outdated decision needs a human, so drop fix_ticket');
  }
  const archViolation = role === 'arch-review' && type === 'violation';
  if (finding.fix_ticket !== undefined && type !== 'fix-ticket' && type !== 'fix' && !archViolation) {
    fail('INVALID_RESULT', `${role} finding ${index}.fix_ticket is only valid on a fix-ticket finding `
      + '(or an architecture violation); remedy: set type to fix-ticket or drop fix_ticket');
  }

  if (role === 'arch-review') {
    if (type === 'violation') {
      findingText(finding, ['adr', 'adr_id'], `${role} finding ${index}.adr`);
      findingText(finding, ['section', 'adr_section'], `${role} finding ${index}.section`);
      const file = findingText(finding, ['file', 'path'], `${role} finding ${index}.file`);
      findingLine(finding, `${role} finding ${index}`);
      findingText(finding, ['hunk', 'location'], `${role} finding ${index}.hunk`);
      findingText(finding, ['remediation', 'minimal_remediation'], `${role} finding ${index}.remediation`);
      findingText(finding, ['summary', 'reason'], `${role} finding ${index}.summary`);
      if (!file) fail('INCOMPLETE_FINDING', `${role} finding ${index}.file is required`);
      if (finding.fix_ticket !== undefined) validateFixTicket(finding, index, role);
    } else if (type === 'adr-outdated') {
      findingText(finding, ['adr', 'adr_id'], `${role} finding ${index}.adr`);
      findingText(finding, ['decision', 'section', 'adr_section'], `${role} finding ${index}.decision`);
      findingText(finding, ['reality', 'contradiction'], `${role} finding ${index}.reality`);
      findingText(finding, ['human_decision', 'question', 'remediation'], `${role} finding ${index}.human_decision`);
      findingText(finding, ['summary', 'reason'], `${role} finding ${index}.summary`);
    } else if (type === 'note' || type === 'informational') {
      findingText(finding, ['summary', 'reason'], `${role} finding ${index}.summary`);
    } else {
      if (finding.blocking === true) {
        fail('INCOMPLETE_FINDING', `${role} finding ${index} has blocking unsupported type ${JSON.stringify(rawType)}`);
      }
      const summary = findingText(finding, ['summary', 'reason'], `${role} finding ${index}.summary`);
      const normalized = {
        ...finding,
        id,
        type: 'informational',
        original_type: rawType,
        summary,
        blocking: false,
      };
      NORMALIZED_UNKNOWN_ARCH_FINDINGS.add(normalized);
      return normalized;
    }
  } else if (role === 'integrator') {
    if (type === 'fix-ticket' || type === 'fix') {
      validateFixTicket(finding, index, role);
      findingText(finding, ['summary', 'reason'], `${role} finding ${index}.summary`);
    } else if (type === 'human-question' || type === 'human-review') {
      findingText(finding, ['question', 'human_decision'], `${role} finding ${index}.question`);
      findingText(finding, ['evidence', 'location', 'file'], `${role} finding ${index}.evidence`);
      findingText(finding, ['summary', 'reason'], `${role} finding ${index}.summary`);
    } else if (type === 'violation' || type === 'adr-outdated' || type === 'note' || type === 'informational') {
      findingText(finding, ['summary', 'reason'], `${role} finding ${index}.summary`);
      findingText(finding, ['evidence', 'location', 'file'], `${role} finding ${index}.evidence`);
    } else {
      fail('INCOMPLETE_FINDING', `${role} finding ${index} has unsupported type ${JSON.stringify(rawType)}`);
    }
  }
  return { ...finding, id, type, blocking };
}

function completeFindingIndex(result, role) {
  if (!Array.isArray(result.findings)) {
    fail('MISSING_ARTIFACT', `${role} judgment must return a complete findings array`);
  }
  if (role === 'code-review' && result.findings.length > 128) fail('INCOMPLETE_FINDING', 'code-review exceeds 128 findings');
  const seen = new Set();
  const findings = result.findings.map((finding, index) => {
    const normalized = completeFinding(finding, index, role);
    if (seen.has(normalized.id)) fail('DUPLICATE_FINDING_ID', `${role} finding id ${normalized.id} appears more than once`);
    seen.add(normalized.id);
    return normalized;
  });
  const blockingCount = findings.filter((finding) => finding.blocking).length;
  if (result.finding_count !== undefined
      && (!Number.isInteger(result.finding_count) || result.finding_count !== findings.length)) {
    fail('JUDGMENT_COUNT_MISMATCH', `${role} finding_count does not match the complete finding index`, {
      declared: result.finding_count,
      actual: findings.length,
    });
  }
  if (!Number.isInteger(result.blocking_count) || result.blocking_count < 0) {
    fail('INVALID_RESULT', `${role} judgment blocking_count must be a non-negative integer`);
  }
  if (result.blocking_count !== blockingCount) {
    fail('JUDGMENT_COUNT_MISMATCH', `${role} blocking_count does not match the complete finding index`, {
      declared: result.blocking_count,
      actual: blockingCount,
    });
  }
  return { findings, finding_count: findings.length, blocking_count: blockingCount };
}

function aliasValue(source, keys, label) {
  let selected;
  let present = false;
  for (const key of keys) {
    if (source[key] === undefined) continue;
    if (present && stable(selected) !== stable(source[key])) {
      fail('JUDGMENT_IDENTITY_MISMATCH', `${label} has conflicting aliases`);
    }
    selected = source[key];
    present = true;
  }
  return present ? selected : undefined;
}

function canonicalTicketSet(value, label) {
  if (!Array.isArray(value)) fail('MISSING_JUDGMENT_CONTEXT', `${label} must be an array`);
  const seen = new Set();
  const entries = value.map((item, index) => {
    const source = typeof item === 'string' ? { id: item } : item;
    if (!object(source)) fail('MISSING_JUDGMENT_CONTEXT', `${label}[${index}] must be an object or ticket id`);
    const id = compactAlias(source, ['id', 'ticket'], `${label}[${index}].id`);
    if (seen.has(id)) fail('DUPLICATE_TICKET_ID', `${label} contains ${id} more than once`);
    seen.add(id);
    const out = { id };
    const aliases = [
      ['pr', 'pr'],
      ['head', 'head'],
      ['head_sha', 'head'],
      ['head_tree', 'head_tree'],
      ['base', 'base'],
      ['base_ref', 'base'],
      ['base_tree', 'base_tree'],
      ['branch', 'branch'],
    ];
    for (const [from, to] of aliases) {
      if (source[from] === undefined) continue;
      const value = to === 'pr'
        ? roleNumber(source[from], `${label}[${index}].pr`)
        : to === 'head' || to === 'head_tree' || to === 'base_tree'
          ? sha(source[from], `${label}[${index}].${to}`)
          : compactIdentity(source[from], `${label}[${index}].${to}`);
      if (out[to] !== undefined && out[to] !== value) {
        fail('JUDGMENT_IDENTITY_MISMATCH', `${label}[${index}] supplies conflicting ${to} identities`);
      }
      out[to] = value;
    }
    return out;
  });
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}

function ticketSetFor(input, result, role, metadata) {
  if (role !== 'pr-sentinel' && role !== 'integrator'
      && role !== 'code-review' && !(role === 'arch-review' && metadata.ticket.startsWith('phase='))) return { entries: [], digest: null };
  const supplied = aliasValue(input, ['ticketSet', 'ticket_set'], `${role} input ticket set`);
  const resultValue = aliasValue(result, ['ticket_set', 'ticketSet'], `${role} result ticket set`);
  if (supplied === undefined) fail('MISSING_JUDGMENT_CONTEXT', `${role} requires the guarded/merged ticket set before dispatch`);
  if (resultValue === undefined) fail('MISSING_ARTIFACT', `${role} sealed result is missing its ticket set`);
  const expected = canonicalTicketSet(supplied, `${role} ticket set`);
  const actual = canonicalTicketSet(resultValue, `${role} result ticket set`);
  if (['arch-review', 'code-review'].includes(role) && stable(supplied) !== stable(resultValue))
    fail('JUDGMENT_IDENTITY_MISMATCH', 'sealed membership differs from the authenticated membership and evidence');
  if (stable(expected) !== stable(actual)) {
    fail('JUDGMENT_IDENTITY_MISMATCH', `${role} result ticket set does not match the authenticated input ticket set`);
  }
  // The producer may use strings or structured ticket entries. Digest the
  // authenticated ticket-set representation after validating its contents so
  // the envelope can preserve the exact round subject the caller dispatched.
  let expectedDigest;
  try {
    expectedDigest = role === 'code-review' && AUTHENTICATED_CODE_REVIEW_MEMBERSHIP.has(metadata)
      ? AUTHENTICATED_CODE_REVIEW_MEMBERSHIP.get(metadata) : digest(JSON.stringify(supplied));
  } catch (error) {
    fail('MISSING_JUDGMENT_CONTEXT', `${role} ticket set is not JSON-serializable: ${error.message}`);
  }
  const resultDigest = aliasValue(result, ['ticket_set_digest', 'ticketSetDigest'], `${role} result ticket-set digest`);
  const inputDigest = aliasValue(input, ['ticketSetDigest', 'ticket_set_digest'], `${role} input ticket-set digest`);
  if (resultDigest !== undefined && inputDigest !== undefined && resultDigest !== inputDigest) {
    fail('JUDGMENT_DIGEST_MISMATCH', `${role} result and input ticket-set digests disagree`);
  }
  const suppliedDigest = resultDigest === undefined ? inputDigest : resultDigest;
  if (suppliedDigest !== undefined && suppliedDigest !== expectedDigest) {
    fail('JUDGMENT_DIGEST_MISMATCH', `${role} ticket-set digest does not match the complete ticket set`, {
      expected: expectedDigest,
      actual: suppliedDigest,
    });
  }
  if (role === 'pr-sentinel') {
    const expectedSubject = `round:${expectedDigest}`;
    if (!metadata || metadata.ticket !== expectedSubject) {
      fail('JUDGMENT_IDENTITY_MISMATCH', 'sentinel ticket set does not match the authenticated round subject', {
        expected: expectedSubject,
        actual: metadata && metadata.ticket,
      });
    }
  }
  return { entries: expected, digest: expectedDigest };
}

function reviewedIdentity(result, role, identity, input) {
  const requireSha = (value, label, expected) => {
    if (value === undefined) fail('MISSING_REVIEWED_REVISION', `${role} result must report ${label}`);
    const actual = sha(value, label);
    if (expected !== undefined && actual !== expected) {
      fail('JUDGMENT_IDENTITY_MISMATCH', `${role} result ${label} does not match the live reviewed identity`, {
        expected,
        actual,
      });
    }
    return actual;
  };
  const shaAlias = (source, keys, label) => {
    let selected;
    let present = false;
    for (const key of keys) {
      if (source[key] === undefined) continue;
      const value = sha(source[key], `${label} (${key})`);
      if (present && selected !== value) {
        fail('JUDGMENT_IDENTITY_MISMATCH', `${label} has conflicting aliases`);
      }
      selected = value;
      present = true;
    }
    return present ? selected : undefined;
  };
  const reportedSha = (keys, label, expected) => requireSha(shaAlias(result, keys, label), label, expected);
  const head = reportedSha(['head', 'head_sha'], 'reviewed head', identity.head);
  if (role === 'pr-sentinel') {
    const headTree = result.head_tree === undefined
      ? identity.head_tree
      : requireSha(shaAlias(result, ['head_tree'], 'reviewed head tree'), 'reviewed head tree', identity.head_tree);
    return {
      head,
      head_tree: headTree,
      base: identity.base,
      base_commit: identity.base_commit,
      base_tree: identity.base_tree,
      merge_base: identity.merge_base,
      merge_base_tree: identity.merge_base_tree,
    };
  }
  const headTree = result.head_tree === undefined
    ? identity.head_tree
    : requireSha(shaAlias(result, ['head_tree'], 'reviewed head tree'), 'reviewed head tree', identity.head_tree);
  if (role === 'arch-review' || role === 'code-review') {
    if (role === 'code-review' && result.base_commit !== undefined) requireSha(result.base_commit, 'reviewed base commit', identity.base_commit);
    const baseTree = requireSha(
      shaAlias(result, ['base_tree', 'merge_base_tree'], 'reviewed merge-base tree'),
      'reviewed merge-base tree',
      identity.merge_base_tree,
    );
    return {
      head,
      head_tree: headTree,
      base: identity.base,
      base_commit: identity.base_commit,
      // Architecture review judges the merge-base tree. The manifest's
      // top-level base_tree remains the live integration-ref tree.
      base_tree: baseTree,
      base_ref_tree: identity.base_tree,
      merge_base: identity.merge_base,
      merge_base_tree: baseTree,
    };
  }
  const rawBaseValue = aliasValue(result, ['base', 'base_ref'], 'reviewed integration base');
  const rawBase = rawBaseValue === undefined ? undefined : compactIdentity(rawBaseValue, 'reviewed integration base');
  const resolvedBaseRef = rawBase === undefined
    ? null
    : liveBaseRef({ ...(input || {}), base: rawBase, baseRef: undefined }, identity.worktree);
  const resolvedBaseCommit = resolvedBaseRef === null
    ? null
    : gitCommitIfPresent(input || {}, identity.worktree, resolvedBaseRef);
  const base = resolvedBaseCommit === identity.base_commit.toLowerCase()
    ? identity.base
    : rawBase;
  if (base !== identity.base) {
    fail('JUDGMENT_IDENTITY_MISMATCH', `${role} result base does not match the live integration base`, {
      expected: identity.base,
      actual: base,
    });
  }
  const baseTree = requireSha(result.base_tree, 'reviewed base tree', identity.base_tree);
  return {
    head,
    head_tree: headTree,
    base: identity.base,
    base_commit: identity.base_commit,
    base_tree: baseTree,
    merge_base: identity.merge_base,
    merge_base_tree: identity.merge_base_tree,
  };
}

function dutyEntries(value, label, ticketIds, kind) {
  if (!Array.isArray(value)) fail('MISSING_ARTIFACT', `${label} must be an array`);
  return value.map((entry, index) => {
    if (!object(entry)) fail('INCOMPLETE_DUTY', `${label}[${index}] must be an object`);
    const ticket = compactAlias(entry, ['ticket', 'id'], `${label}[${index}].ticket`);
    if (!ticketIds.has(ticket)) {
      fail('JUDGMENT_IDENTITY_MISMATCH', `${label}[${index}] names a ticket outside the guarded set`, { ticket });
    }
    const duty = compactAlias(entry, ['duty', 'action'], `${label}[${index}].duty`);
    const statusValue = aliasValue(entry, ['status', 'outcome'], `${label}[${index}].status`);
    if (statusValue === undefined) fail('INCOMPLETE_DUTY', `${label}[${index}].status is required`);
    const status = roleText(statusValue, `${label}[${index}].status`);
    const allowed = kind === 'performed' ? SENTINEL_PERFORMED_STATUSES : SENTINEL_REFUSED_STATUSES;
    if (!allowed.has(status)) {
      fail('INCOMPLETE_DUTY', `${label}[${index}].status must be ${[...allowed].join(' or ')}`, {
        status,
      });
    }
    if (kind === 'refused') roleText(entry.reason, `${label}[${index}].reason`);
    const occurrence = entry.duty_id === undefined && entry.occurrence === undefined
      ? undefined
      : compactAlias(entry, ['duty_id', 'occurrence'], `${label}[${index}].duty_id`);
    return { ...entry, ticket, duty, status, ...(occurrence === undefined ? {} : { duty_id: occurrence }) };
  });
}

function judgmentSubject(role, metadata, identity, input, ticketSet, pr) {
  if (role === 'pr-sentinel') return `round:${ticketSet.digest}`;
  if (role === 'integrator') {
    const phase = compactIdentity(input.phase, 'integration phase');
    const target = require('./architecture-target.cjs');
    const repository = target.repositoryIdentity(identity.worktree);
    try { return target.buildSubject('integrator', { phase, repository, tickets: ticketSet.digest }); }
    catch { return fail('INVALID_RESULT', 'integration subject needs a numbered phase directory and a 64-hex ticket digest'); }
  }
  if (role === 'code-review' || (role === 'arch-review' && metadata.ticket.startsWith('phase='))) {
    const aggregate = require('./architecture-target.cjs').PHASE_SUBJECT.exec(metadata.ticket);
    if (!aggregate || aggregate[2] !== identity.repository.identity || aggregate[3] !== ticketSet.digest
        || Number(aggregate[4]) !== pr || aggregate[5] !== identity.head || aggregate[6] !== identity.base_commit)
      fail('JUDGMENT_IDENTITY_MISMATCH', 'aggregate architecture identity differs from the authenticated PR and membership');
    return metadata.ticket;
  }
  return `ticket=${metadata.ticket};pr=${pr}`;
}

function judgmentResultData(result, metadata, input, identity) {
  assertAgentReceiptIsNotForged(result, metadata.trusted);
  if (!object(result)) fail('INVALID_RESULT', 'judgment result must be an object');
  const role = metadata.role;
  const ticketSet = ticketSetFor(input, result, role, metadata);
  if (role === 'code-review') return codeReviewResultData(result, metadata, input, identity, ticketSet);
  if (role === 'arch-review') {
    if (result.id !== metadata.ticket) {
      fail('ARTIFACT_IDENTITY_MISMATCH', 'architecture judgment id does not match the authenticated ticket', {
        expected_ticket: metadata.ticket,
        actual_id: result.id,
      });
    }
    const suppliedPr = aliasValue(input, ['pr', 'prNumber'], 'architecture review PR');
    if (suppliedPr === undefined) {
      fail('MISSING_JUDGMENT_CONTEXT', 'architecture review requires the reviewed PR before dispatch');
    }
    const pr = roleNumber(suppliedPr, 'architecture review PR');
    if (result.pr !== pr) fail('ARTIFACT_IDENTITY_MISMATCH', 'architecture judgment PR does not match the reviewed PR');
    const verdict = result.verdict;
    if (!['conform', 'violation', 'adr-outdated'].includes(verdict)) {
      fail('INVALID_RESULT', 'architecture judgment verdict must be conform, violation, or adr-outdated', { verdict });
    }
    const findings = completeFindingIndex(result, role);
    const conformRetainsOnlyUnknownNotes = findings.findings.every((finding) => (
      NORMALIZED_UNKNOWN_ARCH_FINDINGS.has(finding)
      && finding.type === 'informational'
      && finding.blocking === false
    ));
    if (verdict === 'conform' && findings.finding_count !== 0 && !conformRetainsOnlyUnknownNotes) {
      fail('JUDGMENT_OUTCOME_MISMATCH', 'conform architecture judgment must retain an empty finding index');
    }
    if (verdict !== 'conform' && findings.blocking_count === 0) {
      fail('JUDGMENT_OUTCOME_MISMATCH', `${verdict} architecture judgment must retain its blocking findings`);
    }
    const reviewed = reviewedIdentity(result, role, identity, input);
    return {
      role,
      subject: judgmentSubject(role, metadata, identity, input, ticketSet, pr),
      verdict,
      outcome: verdict,
      summary: roleText(result.summary || verdict, 'architecture judgment summary'),
      blocking_count: findings.blocking_count,
      finding_count: findings.finding_count,
      reviewed,
      ticket_set_digest: ticketSet.digest,
      pr,
      findings: findings.findings,
    };
  }

  if (role === 'integrator') {
    const phase = compactIdentity(input.phase, 'integration phase');
    if (result.phase !== undefined && result.phase !== phase) {
      fail('JUDGMENT_IDENTITY_MISMATCH', 'integrator result phase does not match the authenticated phase', {
        expected: phase,
        actual: result.phase,
      });
    }
    const outcome = result.outcome;
    if (!['passed', 'needs-fix', 'human-review-required'].includes(outcome)) {
      fail('INVALID_RESULT', 'integrator outcome must be passed, needs-fix, or human-review-required', { outcome });
    }
    const findings = completeFindingIndex(result, role);
    if (outcome === 'passed' && findings.blocking_count !== 0) {
      fail('JUDGMENT_OUTCOME_MISMATCH', 'passed integration judgment cannot contain blocking findings');
    }
    if (outcome !== 'passed' && findings.blocking_count === 0) {
      fail('JUDGMENT_OUTCOME_MISMATCH', `${outcome} integration judgment must retain its complete findings`);
    }
    const subject = judgmentSubject(role, metadata, identity, input, ticketSet);
    if (metadata.ticket !== subject) {
      fail('JUDGMENT_IDENTITY_MISMATCH', 'integrator result does not match the authenticated phase subject', {
        expected: subject,
        actual: metadata.ticket,
      });
    }
    const reviewed = reviewedIdentity(result, role, identity, input);
    return {
      role,
      subject,
      phase,
      outcome,
      summary: roleText(result.summary || outcome, 'integration judgment summary'),
      blocking_count: findings.blocking_count,
      finding_count: findings.finding_count,
      reviewed,
      ticket_set_digest: ticketSet.digest,
      findings: findings.findings,
    };
  }

  const outcome = result.outcome || result.status;
  if (!['clear', 'blocked', 'awaiting-human'].includes(outcome)) {
    fail('INVALID_RESULT', 'sentinel outcome must be clear, blocked, or awaiting-human', { outcome });
  }
  const ticketIds = new Set(ticketSet.entries.map((entry) => entry.id));
  const performed = dutyEntries(result.performed, 'sentinel performed duties', ticketIds, 'performed');
  const refused = dutyEntries(result.refused, 'sentinel refused duties', ticketIds, 'refused');
  const allDuties = [...performed, ...refused];
  const dutyKeys = new Set();
  const covered = new Set();
  for (const entry of allDuties) {
    const dutyKey = `${entry.ticket}\u0000${entry.duty}\u0000${entry.duty_id || ''}`;
    if (dutyKeys.has(dutyKey)) {
      fail('DUPLICATE_DUTY', `sentinel result reports the same duty occurrence more than once for ${entry.ticket}`, {
        ticket: entry.ticket,
        duty: entry.duty,
      });
    }
    dutyKeys.add(dutyKey);
    covered.add(entry.ticket);
  }
  if (covered.size !== ticketIds.size || [...ticketIds].some((id) => !covered.has(id))) {
    fail('INCOMPLETE_DUTY_SET', 'sentinel result does not report a duty for every guarded ticket');
  }
  if (!Number.isInteger(result.blocking_count) || result.blocking_count < 0) {
    fail('INVALID_RESULT', 'sentinel blocking_count must be a non-negative integer');
  }
  if (result.blocking_count !== refused.length) {
    fail('JUDGMENT_COUNT_MISMATCH', 'sentinel blocking_count does not match refused duties', {
      declared: result.blocking_count,
      actual: refused.length,
    });
  }
  const dutyCount = performed.length + refused.length;
  if (result.finding_count !== undefined
      && (!Number.isInteger(result.finding_count) || result.finding_count !== dutyCount)) {
    fail('JUDGMENT_COUNT_MISMATCH', 'sentinel finding_count does not match performed and refused duties', {
      declared: result.finding_count,
      actual: dutyCount,
    });
  }
  if ((outcome === 'clear' && refused.length > 0) || (outcome !== 'clear' && refused.length === 0)) {
    fail('JUDGMENT_OUTCOME_MISMATCH', 'sentinel outcome does not match its refused live duties');
  }
  return {
    role,
    subject: judgmentSubject(role, metadata, identity, input, ticketSet),
    outcome,
    summary: roleText(result.summary || outcome, 'sentinel summary'),
    blocking_count: refused.length,
    finding_count: dutyCount,
    performed,
    refused,
    reviewed: reviewedIdentity({
      head: result.head === undefined && result.head_sha === undefined
        ? identity.head
        : result.head || result.head_sha,
      ...(result.head_tree === undefined ? {} : { head_tree: result.head_tree }),
    }, role, identity, input),
    ticket_set_digest: ticketSet.digest,
    findings: [],
  };
}

function judgmentEnvelope(data, files) {
  const evidenceIndex = fileReference(files.evidence.relative, files.evidence.content);
  const findingsIndex = fileReference(files.findings.relative, files.findings.content);
  const envelope = {
    schema: JUDGMENT_ENVELOPE_SCHEMA,
    version: ENVELOPE_VERSION,
    role: data.role,
    subject: data.subject,
    outcome: data.outcome,
    ...(data.verdict === undefined ? {} : { verdict: data.verdict }),
    summary: capSummary(data.summary),
    blocking_count: data.blocking_count,
    finding_count: data.finding_count,
    reviewed_head: data.reviewed.head,
    reviewed_head_tree: data.reviewed.head_tree,
    reviewed_base: data.reviewed.base,
    reviewed_base_commit: data.reviewed.base_commit,
    reviewed_base_tree: data.reviewed.base_tree,
    reviewed_merge_base: data.reviewed.merge_base,
    reviewed_base_tree_at_merge: data.reviewed.merge_base_tree,
    ...(data.phase === undefined ? {} : { phase: data.phase }),
    ...(data.pr === undefined ? {} : { pr: data.pr }),
    ...(data.ticket_set_digest === null ? {} : { ticket_set_digest: data.ticket_set_digest }),
    evidence_index: evidenceIndex,
    evidence_index_ref: evidenceIndex,
    findings_index: findingsIndex,
    findings_index_ref: findingsIndex,
    ...(data.role === 'pr-sentinel' ? {
      performed_count: data.performed.length,
      refused_count: data.refused.length,
      duties_index: findingsIndex,
    } : {}),
  };
  if (bytes(JSON.stringify(envelope)) > ENVELOPE_MAX_BYTES) {
    fail('ENVELOPE_TOO_LARGE', `judgment result envelope exceeds ${ENVELOPE_MAX_BYTES} UTF-8 bytes`);
  }
  return envelope;
}

function judgmentManifest(data, metadata, files, envelope, dispatchId) {
  const manifest = {
    schema: ROLE_ARTIFACT_SCHEMA,
    version: ENVELOPE_VERSION,
    artifact_kind: 'judgment',
    producer_dispatch: dispatchId,
    producer_dispatch_id: dispatchId,
    dispatch_id: dispatchId,
    producer_launch: metadata.trusted.receipt.launch_id,
    runtime: metadata.runtime,
    role: data.role,
    subject: data.subject,
    boundary_subject: metadata.ticket,
    ticket: data.role === 'pr-sentinel' ? undefined : metadata.ticket,
    ...(data.phase === undefined ? {} : { phase: data.phase }),
    ...(data.pr === undefined ? {} : { pr: data.pr }),
    repository: metadata.identity.repository,
    repository_realpath: metadata.identity.repository.root,
    repository_identity: metadata.identity.repository.identity,
    worktree: metadata.identity.worktree,
    worktree_realpath: metadata.identity.worktree,
    head: metadata.identity.head,
    head_tree: metadata.identity.head_tree,
    base: metadata.identity.base,
    base_commit: metadata.identity.base_commit,
    base_tree: metadata.identity.base_tree,
    merge_base: metadata.identity.merge_base,
    merge_base_tree: metadata.identity.merge_base_tree,
    reviewed: data.reviewed,
    ticket_set_digest: data.ticket_set_digest,
    ...(data.role === 'code-review' ? codeReviewManifestFields(data) : {}),
    policy_hash: metadata.policy_hash,
    dispatch_context: dispatchContextFor(metadata.trusted),
    source_evidence_path: files.evidence.source_relative,
    files: {
      evidence: fileReference(files.evidence.relative, files.evidence.content),
      findings: fileReference(files.findings.relative, files.findings.content),
    },
    envelope,
  };
  delete manifest.ticket;
  return manifest;
}

function judgmentEvidenceMaximum(role, runtime) {
  return role === 'integrator' || (role === 'arch-review' && runtime === 'codex')
    ? 96 * 1024 : ARCHIVE_MAX_BYTES;
}

function withoutHostTicketSet(value) {
  const rest = { ...value };
  for (const key of ['ticket_set', 'ticket_set_digest', 'ticketSet', 'ticketSetDigest']) delete rest[key];
  return rest;
}

// @invariant: the host ticket_set and its digest replace any model-returned values.
function withHostTicketSet(input) {
  const ticketSet = aliasValue(input, ['ticketSet', 'ticket_set'], 'host ticket set');
  if (ticketSet === undefined || !object(input.result)) return input.result;
  return { ...withoutHostTicketSet(input.result), ticket_set: ticketSet, ticket_set_digest: aliasValue(input, ['ticketSetDigest', 'ticket_set_digest'],
    'host ticket-set digest') ?? digest(JSON.stringify(ticketSet)) };
}

function guardOutcomeEvidence(trusted, role, result) {
  const link = trusted.record.epic;
  if (role !== 'pr-sentinel' || trusted.receipt.runtime !== 'claude' || link?.runtime !== 'claude'
      || link.role !== role || link.dispatch_id !== trusted.dispatchId || !/^guard-[a-f0-9-]{36}$/.test(link.attempt || '')) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'host guard evidence requires a verified bound Claude guard receipt');
  }
  const { outcome, blocking_count, finding_count, performed, refused, pending_duties } = result;
  return Buffer.from('# Guard outcomes\n\n' + JSON.stringify({ outcome, blocking_count, finding_count,
    performed, refused, pending_duties }, null, 2) + '\n', 'utf8');
}

function sealJudgment(value, options) {
  const input = normalizeCall(value, options);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const trusted = trustedRecord(input);
  const role = artifactRole(input, trusted);
  const maximum = ARCHIVE_MAX_BYTES;
  if (!JUDGMENT_ROLES.has(role)) fail('INVALID_ARTIFACT', `judgment artifacts do not support ${role}`);
  const identity = gitIdentity({ ...input, role }, worktree);
  const metadata = trustedMetadata({ ...input, role }, trusted, identity);
  metadata.trusted = trusted;
  const result = withHostTicketSet(input);
  const data = judgmentResultData(result, metadata, input, identity);
  assertCodeReviewLineage(data, identity, trusted, result);
  const maximumEvidence = judgmentEvidenceMaximum(role, trusted.receipt.runtime);
  let sourceRelative;
  let sourceEvidence;
  if (input.hostGuardEvidence === true) {
    sourceRelative = archiveRelative(trusted.dispatchId, JUDGMENT_EVIDENCE_NAMES[role]);
    sourceEvidence = guardOutcomeEvidence(trusted, role, result);
    if (sourceEvidence.length > maximumEvidence) fail('INVALID_ARTIFACT', 'host guard evidence exceeds its complete-byte bound');
  } else {
    const sourceEvidenceName = judgmentEvidenceName(role, input.phase);
    const requestedEvidence = input.evidencePath || input.evidence_path || sourceEvidenceName;
    const evidencePath = judgmentEvidencePath(fsApi, worktree, role, requestedEvidence, 'complete judgment evidence', input.phase);
    assertContainedRegularPath(fsApi, worktree, evidencePath, 'complete judgment evidence');
    sourceRelative = path.relative(worktree, evidencePath);
    sourceEvidence = readImmutableFile(fsApi, evidencePath, 'complete judgment evidence', maximumEvidence);
  }
  if (!sourceEvidence.length) fail('MISSING_ARTIFACT', 'complete judgment evidence is empty');
  if (role === 'arch-review' && trusted.receipt.runtime === 'codex' && result.coverage === undefined
      && digest(sourceEvidence) !== result?.host_context?.evidence_sha256)
    fail('ARTIFACT_DIGEST_MISMATCH', 'complete judgment evidence differs from host-captured digest');
  const currentReview = role === 'code-review'
    ? authenticateCodeReviewAnswer({ trusted, result, evidence: sourceEvidence, identity })
    : ['arch-review', 'integrator'].includes(role)
      ? authenticateCurrentCoverage({ trusted, result, evidence: sourceEvidence, identity }) : null;
  const completeResult = sanitizedRoleResult(result, trusted);
  let findingsBytes;
  try {
    findingsBytes = Buffer.from(`${JSON.stringify(completeResult)}\n`, 'utf8');
  } catch (error) {
    fail('INVALID_RESULT', `complete ${role} judgment is not JSON-serializable: ${error.message}`);
  }
  if (findingsBytes.length > ARCHIVE_MAX_BYTES)
    fail('ARTIFACT_WRITE', 'complete findings exceeds its complete-byte bound');
  const dispatchId = trusted.dispatchId;
  return withArchivePublication(worktree, () => {
  const archiveEvidence = archivePath(worktree, dispatchId, JUDGMENT_EVIDENCE_NAMES[role], 'archived judgment evidence');
  const archiveFindings = archivePath(worktree, dispatchId, FINDINGS_NAME, 'archived judgment findings');
  const evidenceBytes = sourceEvidence;
  const findingsFileBytes = findingsBytes;
  const files = {
    evidence: {
      relative: path.relative(worktree, archiveEvidence),
      source_relative: sourceRelative,
      content: evidenceBytes,
    },
    findings: { relative: path.relative(worktree, archiveFindings), content: findingsFileBytes },
  };
  const envelope = judgmentEnvelope(data, files);
  const manifest = judgmentManifest(data, metadata, files, envelope, dispatchId);
  if (currentReview) manifest.current_review = currentReview;
  const manifestPath = archivePath(worktree, dispatchId, MANIFEST_NAME, 'judgment artifact manifest');
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8');
  preflightArchiveCatalogue(worktree, trusted, manifestPath, manifest, manifestBytes, findingsFileBytes);
  ensureArchiveDirectory(fsApi, worktree, dispatchId);
  writeImmutableArtifactFile(fsApi, archiveEvidence, evidenceBytes, 'archived judgment evidence', maximum);
  writeImmutableArtifactFile(fsApi, archiveFindings, findingsFileBytes, 'archived judgment findings', maximum);
  writeImmutableArtifactFile(fsApi, manifestPath, manifestBytes, 'judgment artifact manifest', maximum);
  const artifactDigest = digest(manifestBytes);
  validateJudgmentManifest({ ...input, artifactPath: manifestPath, artifactDigest });
  retainArchiveAuthority(worktree, trusted, manifestPath, artifactDigest);
  return Object.freeze({
    schema: ROLE_ARTIFACT_SCHEMA,
    artifact_kind: 'judgment',
    artifact_ref: manifestPath,
    artifact_path: manifestPath,
    artifactRef: manifestPath,
    artifact_digest: artifactDigest,
    artifactDigest,
    envelope,
    evidence_index: envelope.evidence_index,
    evidenceIndex: envelope.evidence_index,
    findings_index: envelope.findings_index,
    findingsIndex: envelope.findings_index,
    role,
    subject: data.subject,
    ...(data.phase === undefined ? {} : { phase: data.phase }),
    ...(data.pr === undefined ? {} : { pr: data.pr }),
  });
  });
}

function validateJudgmentManifest(value, options) {
  const input = normalizeCall(value, options);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const trusted = trustedRecord(input);
  const role = artifactRole(input, trusted);
  const maximum = ARCHIVE_MAX_BYTES;
  if (!JUDGMENT_ROLES.has(role)) fail('INVALID_ARTIFACT', `judgment artifacts do not support ${role}`);
  const identity = gitIdentity({ ...input, role }, worktree);
  const metadata = trustedMetadata({ ...input, role }, trusted, identity);
  metadata.trusted = trusted;
  const dispatchId = trusted.dispatchId;
  const expectedManifestPath = archivePath(worktree, dispatchId, MANIFEST_NAME, 'judgment artifact manifest');
  const requestedPath = input.artifactPath || input.artifact_path || input.artifact_ref || expectedManifestPath;
  const manifestResolved = path.resolve(worktree, requestedPath);
  contained(worktree, manifestResolved, 'judgment artifact manifest');
  if (manifestResolved !== expectedManifestPath) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'judgment artifact reference is not the archive for the authenticated dispatch', {
      expected: expectedManifestPath,
      actual: manifestResolved,
    });
  }
  const manifestBytes = readImmutableFile(fsApi, manifestResolved, 'judgment artifact manifest', maximum);
  const manifestRealpath = safeRealpath(fsApi, manifestResolved, 'judgment artifact manifest');
  if (manifestRealpath !== manifestResolved) fail('ARTIFACT_PATH_ESCAPE', 'judgment artifact manifest may not resolve through a symlink');
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    fail('INVALID_ARTIFACT', `judgment artifact manifest is not valid JSON: ${error.message}`);
  }
  if (manifest.schema !== ROLE_ARTIFACT_SCHEMA || manifest.version !== ENVELOPE_VERSION || manifest.artifact_kind !== 'judgment') {
    fail('INVALID_ARTIFACT', 'judgment artifact manifest schema/version/kind is invalid');
  }
  for (const [field, expected] of [
    ['producer_dispatch', dispatchId],
    ['producer_dispatch_id', dispatchId],
    ['dispatch_id', dispatchId],
    ['producer_launch', trusted.receipt.launch_id],
    ['runtime', trusted.receipt.runtime],
    ['role', role],
    ['repository_realpath', identity.repository.root],
    ['repository_identity', identity.repository.identity],
    ['worktree_realpath', identity.worktree],
    ['worktree', identity.worktree],
    ['head', identity.head],
    ['head_tree', identity.head_tree],
    ['base', identity.base],
    ['base_commit', identity.base_commit],
    ['base_tree', identity.base_tree],
    ['merge_base', identity.merge_base],
    ['merge_base_tree', identity.merge_base_tree],
    ['policy_hash', metadata.policy_hash],
  ]) manifestValue(manifest, field, expected);
  verifyDispatchContext(manifest, trusted);
  if (!object(manifest.files) || !object(manifest.files.evidence) || !object(manifest.files.findings)) {
    fail('MISSING_ARTIFACT', 'judgment artifact manifest is missing complete evidence and findings references');
  }
  const sourceEvidenceName = judgmentEvidenceName(role, input.phase);
  const evidence = expectedRoleReference(fsApi, worktree, dispatchId, JUDGMENT_EVIDENCE_NAMES[role], manifest.files.evidence, 'judgment evidence',
    judgmentEvidenceMaximum(role, trusted.receipt.runtime));
  const findings = expectedRoleReference(fsApi, worktree, dispatchId, FINDINGS_NAME, manifest.files.findings, 'judgment findings', maximum);
  if (!evidence.content.length) fail('MISSING_ARTIFACT', 'judgment evidence archive is empty');
  const archivedGuardSource = manifest.source_evidence_path === archiveRelative(dispatchId, JUDGMENT_EVIDENCE_NAMES[role]);
  if (!archivedGuardSource) {
    if (manifest.source_evidence_path !== sourceEvidenceName) {
      fail('MISSING_ARTIFACT', 'judgment artifact manifest is missing the complete evidence source path');
    }
    const sourceEvidencePath = path.resolve(worktree, manifest.source_evidence_path);
    assertContainedRegularPath(fsApi, worktree, sourceEvidencePath, 'complete judgment evidence');
    const currentEvidence = readImmutableFile(fsApi, sourceEvidencePath, 'complete judgment evidence',
      judgmentEvidenceMaximum(role, trusted.receipt.runtime));
    if (!currentEvidence.length) fail('MISSING_ARTIFACT', 'complete judgment evidence is empty');
    if (!currentEvidence.equals(evidence.content)) {
      fail('ARTIFACT_DIGEST_MISMATCH', 'complete judgment evidence changed after the judgment was sealed');
    }
  }
  let result;
  try {
    result = JSON.parse(findings.content.toString('utf8'));
  } catch (error) {
    fail('INVALID_ARTIFACT', `archived judgment findings are not valid JSON: ${error.message}`);
  }
  if (archivedGuardSource && !guardOutcomeEvidence(trusted, role, result).equals(evidence.content))
    fail('ARTIFACT_DIGEST_MISMATCH', 'host guard evidence differs from its archived outcomes');
  const data = judgmentResultData(result, metadata, input, identity);
  assertCodeReviewLineage(data, identity, trusted, result);
  if (manifest.subject !== data.subject
      || manifest.boundary_subject !== metadata.ticket
      || (data.phase !== undefined && manifest.phase !== data.phase)
      || (data.pr !== undefined && manifest.pr !== data.pr)
      || manifest.ticket_set_digest !== data.ticket_set_digest
      || stable(manifest.reviewed) !== stable(data.reviewed)) {
    fail('JUDGMENT_IDENTITY_MISMATCH', 'judgment artifact manifest does not match the authenticated reviewed subject');
  }
  if (role === 'code-review' && stable(codeReviewManifestFields(manifest)) !== stable(codeReviewManifestFields(data)))
    fail('ARTIFACT_DIGEST_MISMATCH', 'code-review manifest differs from complete sealed findings');
  if (!object(manifest.envelope)) fail('MISSING_ARTIFACT', 'judgment artifact is missing its bounded envelope');
  const expectedEnvelope = judgmentEnvelope(data, {
    evidence: { relative: manifest.files.evidence.path, content: evidence.content },
    findings: { relative: manifest.files.findings.path, content: findings.content },
  });
  if (stable(manifest.envelope) !== stable(expectedEnvelope)) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'judgment envelope does not match its complete archived findings');
  }
  if (input.artifactDigest !== undefined && input.artifact_digest !== undefined && input.artifactDigest !== input.artifact_digest) {
    fail('INVALID_ARTIFACT', 'conflicting judgment artifact digest arguments');
  }
  const expectedDigest = input.artifactDigest || input.artifact_digest;
  const actualDigest = digest(manifestBytes);
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    fail('INVALID_ARTIFACT', 'judgment artifact validation requires the expected 64-character manifest digest');
  }
  if (expectedDigest !== actualDigest) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'judgment artifact manifest digest does not match the validated bytes', {
      expected: expectedDigest,
      actual: actualDigest,
    });
  }
  const retainedRecord = role === 'code-review' && fs.existsSync(path.join(archiveAuthorityDirectory(worktree), 'catalogue.json'))
    ? authorityState(worktree).payload.records[dispatchId] : null;
  const currentReview = role === 'code-review'
    ? authenticateCodeReviewAnswer({ trusted, result, evidence: evidence.content, identity,
      retained: retainedRecord?.review_current })
    : ['arch-review', 'integrator'].includes(role)
      ? authenticateCurrentCoverage({ trusted, result, evidence: evidence.content, identity }) : null;
  if (stable(manifest.current_review || null) !== stable(currentReview))
    fail('REVIEW_COVERAGE_INVALID', 'sealed current contract differs from original native authority');
  if (role === 'arch-review' && trusted.receipt.runtime === 'codex') {
    require('./codex-arch-review-context.cjs').validateSealedContext({
      result, receipt: trusted.receipt, dispatchId, worktree, ticket: metadata.ticket, pr: data.pr,
      evidence: evidence.content,
      archivePins: [
        { path: path.relative(worktree, manifestResolved), sha256: actualDigest, bytes: manifestBytes.length },
        { path: manifest.files.evidence.path, sha256: evidence.sha256, bytes: evidence.bytes },
        { path: manifest.files.findings.path, sha256: findings.sha256, bytes: findings.bytes },
      ],
    }, { execFileSync: ioFor(input).execFileSync });
  }
  return Object.freeze({
    schema: ROLE_ARTIFACT_SCHEMA,
    artifact_kind: 'judgment',
    artifact_ref: manifestResolved,
    artifact_path: manifestResolved,
    artifactRef: manifestResolved,
    artifact_digest: actualDigest,
    artifactDigest: actualDigest,
    envelope: manifest.envelope,
    manifest,
    evidence_index: manifest.envelope.evidence_index,
    evidenceIndex: manifest.envelope.evidence_index,
    findings_index: manifest.envelope.findings_index,
    findingsIndex: manifest.envelope.findings_index,
    files: Object.freeze({
      evidence: Object.freeze({
        path: evidence.path,
        relative: evidence.relative,
        bytes: evidence.bytes,
        sha256: evidence.sha256,
        content: evidence.content.toString('utf8'),
      }),
      findings: Object.freeze({
        path: findings.path,
        relative: findings.relative,
        bytes: findings.bytes,
        sha256: findings.sha256,
        content: findings.content.toString('utf8'),
      }),
    }),
    evidence: evidence.content.toString('utf8'),
    findings: role === 'arch-review' ? { ...result, findings: data.findings } : result,
    evidencePath: evidence.path,
    findingsPath: findings.path,
    role,
    subject: data.subject,
    ticket: metadata.ticket,
    ...(data.phase === undefined ? {} : { phase: data.phase }),
    ...(data.pr === undefined ? {} : { pr: data.pr }),
    head: manifest.head,
    producer_head: manifest.head,
    base: manifest.base,
    integration_base: {
      ref: manifest.base,
      commit: manifest.base_commit,
      tree: manifest.base_tree,
    },
  });
}

function genericEnvelope(role, metadata, data, files) {
  const evidenceIndex = fileReference(files.evidence.relative, files.evidence.content);
  const findingsIndex = fileReference(files.findings.relative, files.findings.content);
  if (role === 'ci-fix' || role === 'review-fix') {
    return {
      schema: REPAIR_ENVELOPE_SCHEMA,
      version: ENVELOPE_VERSION,
      role,
      ticket: metadata.ticket,
      subject: metadata.ticket,
      pr: data.pr,
      status: data.status,
      pushed: data.pushed,
      summary: capSummary(data.notes),
      notes: capSummary(data.notes),
      hypothesis: capSummary(data.hypothesis),
      evidence_index: evidenceIndex,
      evidence_index_ref: evidenceIndex,
      findings_index: findingsIndex,
      findings_index_ref: findingsIndex,
    };
  }
  return {
    schema: DRIFT_ENVELOPE_SCHEMA,
    version: ENVELOPE_VERSION,
    role,
    ticket: metadata.ticket,
    subject: metadata.ticket,
    verdict: data.verdict,
    moved_count: data.moved_count,
    reuse_candidates_count: data.reuse_candidates_count,
    evidence_count: data.evidence_count,
    summary: capSummary(data.summary),
    integration_base: {
      ref: metadata.identity.base,
      commit: metadata.identity.base_commit,
      tree: metadata.identity.base_tree,
    },
    evidence_index: evidenceIndex,
    evidence_index_ref: evidenceIndex,
    findings_index: findingsIndex,
    findings_index_ref: findingsIndex,
  };
}

function sealRole(value, options) {
  const input = normalizeCall(value, options);
  if (JUDGMENT_ROLES.has(input.role)) return sealJudgment(input);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const trusted = trustedRecord(input);
  const role = artifactRole(input, trusted);
  const identity = gitIdentity(input, worktree);
  const metadata = trustedMetadata({ ...input, role }, trusted, identity);
  metadata.trusted = trusted;
  if (input.base === undefined && input.baseRef === undefined) {
    fail('INVALID_ARTIFACT', 'repair/drift artifacts require the integration base ref');
  }
  const result = input.result;
  const data = role === 'drift-check'
    ? driftResultData(result, metadata)
    : repairResultData(result, metadata, input);
  const completeResult = sanitizedRoleResult(result, trusted);
  let findingsBytes;
  try {
    findingsBytes = Buffer.from(`${JSON.stringify(completeResult)}\n`, 'utf8');
  } catch (error) {
    fail('INVALID_RESULT', `complete ${role} result is not JSON-serializable: ${error.message}`);
  }
  const sourceEvidence = readImmutableFile(
    fsApi,
    fixedPath(worktree, producerEvidenceName(role), 'producer evidence'),
    'producer evidence',
    ARCHIVE_MAX_BYTES,
  );
  if (!sourceEvidence.length) fail('MISSING_ARTIFACT', `${role} producer evidence is empty`);
  if (findingsBytes.length > ARCHIVE_MAX_BYTES)
    fail('ARTIFACT_WRITE', 'complete findings exceeds its complete-byte bound');
  const dispatchId = trusted.dispatchId;
  return withArchivePublication(worktree, () => {
  const archiveEvidence = archivePath(worktree, dispatchId, producerEvidenceName(role), 'archived producer evidence');
  const archiveFindings = archivePath(worktree, dispatchId, FINDINGS_NAME, 'archived role findings');
  const evidenceBytes = sourceEvidence;
  const findingsFileBytes = findingsBytes;
  const files = {
    evidence: {
      relative: path.relative(worktree, archiveEvidence),
      content: evidenceBytes,
    },
    findings: {
      relative: path.relative(worktree, archiveFindings),
      content: findingsFileBytes,
    },
  };
  const envelope = genericEnvelope(role, metadata, data, files);
  if (bytes(JSON.stringify(envelope)) > ENVELOPE_MAX_BYTES) {
    fail('ENVELOPE_TOO_LARGE', `role result envelope exceeds ${ENVELOPE_MAX_BYTES} UTF-8 bytes`);
  }
  const manifest = {
    schema: ROLE_ARTIFACT_SCHEMA,
    version: ENVELOPE_VERSION,
    artifact_kind: role === 'drift-check' ? 'drift' : 'repair',
    producer_dispatch: dispatchId,
    producer_dispatch_id: dispatchId,
    dispatch_id: dispatchId,
    producer_launch: trusted.receipt.launch_id,
    runtime: metadata.runtime,
    role,
    ticket: metadata.ticket,
    ...(data.pr === undefined ? {} : { pr: data.pr }),
    ...(input.branch !== undefined ? { branch: roleText(input.branch, 'repair branch') } : {}),
    ...(input.planPath !== undefined ? { plan_path: roleText(input.planPath, 'plan path') } : {}),
    repository: metadata.identity.repository,
    repository_realpath: metadata.identity.repository.root,
    repository_identity: metadata.identity.repository.identity,
    worktree: metadata.identity.worktree,
    worktree_realpath: metadata.identity.worktree,
    head: metadata.identity.head,
    head_tree: metadata.identity.head_tree,
    base: metadata.identity.base,
    base_commit: metadata.identity.base_commit,
    base_tree: metadata.identity.base_tree,
    integration_base: {
      ref: metadata.identity.base,
      commit: metadata.identity.base_commit,
      tree: metadata.identity.base_tree,
    },
    policy_hash: metadata.policy_hash,
    dispatch_context: dispatchContextFor(trusted),
    ...(input.attempt !== undefined ? { attempt: roleNumber(input.attempt, 'attempt number') } : {}),
    files: {
      evidence: fileReference(files.evidence.relative, files.evidence.content),
      findings: fileReference(files.findings.relative, files.findings.content),
    },
    envelope,
  };
  const manifestPath = archivePath(worktree, dispatchId, MANIFEST_NAME, 'artifact manifest');
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`, 'utf8');
  preflightArchiveCatalogue(worktree, trusted, manifestPath, manifest, manifestBytes, findingsFileBytes);
  ensureArchiveDirectory(fsApi, worktree, dispatchId);
  writeImmutableArtifactFile(fsApi, archiveEvidence, evidenceBytes, 'archived producer evidence');
  writeImmutableArtifactFile(fsApi, archiveFindings, findingsFileBytes, 'archived role findings');
  const writtenManifest = writeImmutableArtifactFile(fsApi, manifestPath, manifestBytes, 'artifact manifest');
  const artifactDigest = digest(writtenManifest);
  // The host-owned consumer must return only after the exact bytes it is about
  // to hand to the Workflow adapter pass the same receipt/base/path checks used
  // by later direct consumers.  The validated value is intentionally not
  // returned here: readRole would expose complete findings, while the adapter
  // must receive only the bounded envelope and references below.
  validateRoleManifest({
    ...input,
    artifactPath: manifestPath,
    artifactDigest,
  });
  retainArchiveAuthority(worktree, trusted, manifestPath, artifactDigest);
  return Object.freeze({
    schema: ROLE_ARTIFACT_SCHEMA,
    artifact_kind: manifest.artifact_kind,
    artifact_ref: manifestPath,
    artifact_path: manifestPath,
    artifactRef: manifestPath,
    artifact_digest: artifactDigest,
    artifactDigest,
    envelope,
    evidence_index: envelope.evidence_index,
    evidenceIndex: envelope.evidence_index,
    findings_index: envelope.findings_index,
    findingsIndex: envelope.findings_index,
    role,
    ticket: metadata.ticket,
    ...(data.pr === undefined ? {} : { pr: data.pr }),
  });
  });
}

function gitObjectIdentity(input, worktree, revision, label) {
  const commit = git(input, worktree, ['rev-parse', '--verify', `${revision}^{commit}`], `${label} commit`);
  const tree = git(input, worktree, ['rev-parse', '--verify', `${commit}^{tree}`], `${label} tree`);
  return { commit: sha(commit, `${label} commit`), tree: sha(tree, `${label} tree`) };
}

// @invariant: a recorded epic or stacked base stays current while it is an ancestor of the live tip.
function baseAdvanced(input, worktree, recorded, live) {
  try {
    if (gitObjectIdentity(input, worktree, recorded.commit, 'recorded integration base').tree !== recorded.tree) return false;
    ioFor(input).execFileSync('git', ['-C', worktree, 'merge-base', '--is-ancestor', recorded.commit, live.commit], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function verifyArchivedReference(fsApi, worktree, reference, label, maximum) {
  if (!object(reference)
      || typeof reference.path !== 'string'
      || !reference.path.startsWith(`${ARTIFACT_ARCHIVE_DIR}${path.sep}`)
      || !Number.isInteger(reference.bytes) || reference.bytes < 0
      || reference.content_bytes !== reference.bytes
      || typeof reference.sha256 !== 'string' || reference.sha256 !== reference.digest
      || !/^[a-f0-9]{64}$/.test(reference.sha256)) {
    fail('INVALID_ARTIFACT', `${label} file reference is malformed`);
  }
  const file = path.resolve(worktree, reference.path);
  contained(worktree, file, label);
  const real = safeRealpath(fsApi, file, label);
  if (real !== file) fail('ARTIFACT_PATH_ESCAPE', `${label} may not resolve through a symlink`, { path: file });
  if (maximum !== undefined && reference.bytes > maximum) fail('INVALID_ARTIFACT', label + ' reference exceeds its complete-byte bound');
  const content = readImmutableFile(fsApi, file, label, maximum, maximum === undefined ? undefined : reference.bytes);
  if (content.length !== reference.bytes || digest(content) !== reference.sha256) {
    fail('ARTIFACT_DIGEST_MISMATCH', `${label} content does not match its sealed digest`, { path: file });
  }
  return {
    path: file,
    relative: reference.path,
    bytes: content.length,
    sha256: reference.sha256,
    content,
  };
}

function expectedRoleReference(fsApi, worktree, dispatchId, name, reference, label, maximum) {
  const expected = archiveRelative(dispatchId, name);
  if (!object(reference) || reference.path !== expected) {
    fail('ARTIFACT_IDENTITY_MISMATCH', `${label} does not belong to the authenticated producer dispatch`, {
      expected,
      actual: reference && reference.path,
    });
  }
  return verifyArchivedReference(fsApi, worktree, reference, label, maximum);
}

function manifestValue(manifest, field, expected, code = 'STALE_ARTIFACT') {
  if (manifest[field] !== expected) {
    fail(code, `artifact ${field} does not match the authenticated producer identity`, {
      field, expected, actual: manifest[field],
    });
  }
}

function validateRoleResult(result, role, metadata, input) {
  const data = role === 'drift-check'
    ? driftResultData(result, metadata)
    : repairResultData(result, metadata, input);
  return data;
}

function validateRoleManifest(value, options) {
  const input = normalizeCall(value, options);
  if (JUDGMENT_ROLES.has(input.role)) return validateJudgmentManifest(input);
  const fsApi = ioFor(input).fs;
  const worktree = safeRealpath(fsApi, input.worktreePath, 'worktree');
  const trusted = trustedRecord(input);
  const role = artifactRole(input, trusted);
  const identity = gitIdentity(input, worktree);
  const historical = input.historical === true;
  const dispatchId = trusted.dispatchId;
  const expectedManifestPath = archivePath(worktree, dispatchId, MANIFEST_NAME, 'artifact manifest');
  const requestedPath = input.artifactPath || input.artifact_path || input.artifact_ref || expectedManifestPath;
  const manifestResolved = path.resolve(worktree, requestedPath);
  contained(worktree, manifestResolved, 'artifact manifest');
  if (manifestResolved !== expectedManifestPath) {
    fail('ARTIFACT_IDENTITY_MISMATCH', 'artifact reference is not the archive for the authenticated dispatch', {
      expected: expectedManifestPath,
      actual: manifestResolved,
    });
  }
  const manifestBytes = readImmutableFile(fsApi, manifestResolved, 'artifact manifest');
  const manifestRealpath = safeRealpath(fsApi, manifestResolved, 'artifact manifest');
  if (manifestRealpath !== manifestResolved) {
    fail('ARTIFACT_PATH_ESCAPE', 'artifact manifest may not resolve through a symlink', {
      path: manifestResolved,
    });
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (error) {
    fail('INVALID_ARTIFACT', `artifact manifest is not valid JSON: ${error.message}`);
  }
  if (identity.base_unresolved) {
    if (manifest.base === `origin/${identity.base}`) identity.base = manifest.base;
    identity.base_commit = sha(manifest.base_commit, 'artifact base commit');
    identity.base_tree = sha(manifest.base_tree, 'artifact base tree');
  }
  const metadata = trustedMetadata({ ...input, role }, trusted, identity);
  metadata.trusted = trusted;
  if (manifest.schema !== ROLE_ARTIFACT_SCHEMA || manifest.version !== ENVELOPE_VERSION) {
    fail('INVALID_ARTIFACT', 'role artifact manifest schema/version is invalid');
  }
  manifestValue(manifest, 'artifact_kind', role === 'drift-check' ? 'drift' : 'repair', 'INVALID_ARTIFACT');
  for (const [field, expected] of [
    ['producer_dispatch', dispatchId],
    ['producer_dispatch_id', dispatchId],
    ['dispatch_id', dispatchId],
    ['producer_launch', trusted.receipt.launch_id],
    ['runtime', trusted.receipt.runtime],
    ['role', role],
    ['ticket', metadata.ticket],
    ['repository_realpath', identity.repository.root],
    ['repository_identity', identity.repository.identity],
    ['worktree_realpath', identity.worktree],
    ['worktree', identity.worktree],
    ['base', identity.base],
    ['policy_hash', metadata.policy_hash],
  ]) manifestValue(manifest, field, expected);
  const recordedHead = sha(manifest.head, 'artifact producer head');
  const recordedHeadTree = sha(manifest.head_tree, 'artifact producer head tree');
  if (historical) {
    const recorded = gitObjectIdentity(input, worktree, recordedHead, 'recorded producer head');
    if (recorded.tree !== recordedHeadTree) {
      fail('STALE_ARTIFACT', 'historical artifact producer head tree no longer matches the recorded revision');
    }
  } else {
    manifestValue(manifest, 'head', identity.head);
    manifestValue(manifest, 'head_tree', identity.head_tree);
  }
  const recordedBase = {
    commit: sha(manifest.base_commit, 'artifact base commit'),
    tree: sha(manifest.base_tree, 'artifact base tree'),
  };
  const liveBase = { commit: identity.base_commit, tree: identity.base_tree };
  if (historical) {
    const base = gitObjectIdentity(input, worktree, recordedBase.commit, 'recorded integration base');
    if (base.tree !== recordedBase.tree) {
      fail('STALE_ARTIFACT', 'historical artifact integration-base tree no longer matches the recorded revision');
    }
  } else if ((recordedBase.commit !== liveBase.commit || recordedBase.tree !== liveBase.tree)
      && !(role !== 'drift-check' && /^(?:origin[/])?(?:epic|ticket)[/]/.test(identity.base)
        && baseAdvanced(input, worktree, recordedBase, liveBase))) {
    fail('STALE_ARTIFACT', 'artifact integration-base identity is stale', {
      expected: liveBase,
      actual: recordedBase,
    });
  }
  if (!object(manifest.repository)
      || manifest.repository.root !== identity.repository.root
      || manifest.repository.identity !== identity.repository.identity) {
    fail('STALE_ARTIFACT', 'artifact repository identity does not match the live repository');
  }
  verifyDispatchContext(manifest, trusted);
  if (role === 'ci-fix' || role === 'review-fix') {
    const expectedPr = input.pr === undefined ? input.prNumber : input.pr;
    roleNumber(expectedPr, 'repair PR');
    manifestValue(manifest, 'pr', expectedPr, 'ARTIFACT_IDENTITY_MISMATCH');
  }
  if (input.branch !== undefined) manifestValue(manifest, 'branch', roleText(input.branch, 'repair branch'), 'ARTIFACT_IDENTITY_MISMATCH');
  if (input.planPath !== undefined) manifestValue(manifest, 'plan_path', roleText(input.planPath, 'plan path'), 'ARTIFACT_IDENTITY_MISMATCH');
  if (!object(manifest.files) || !object(manifest.files.evidence) || !object(manifest.files.findings)) {
    fail('MISSING_ARTIFACT', 'role artifact manifest is missing complete evidence and findings references');
  }
  if (!object(manifest.envelope)) fail('MISSING_ARTIFACT', 'role artifact manifest is missing its bounded envelope');
  if (bytes(JSON.stringify(manifest.envelope)) > ENVELOPE_MAX_BYTES) {
    fail('ENVELOPE_TOO_LARGE', `role artifact envelope exceeds ${ENVELOPE_MAX_BYTES} UTF-8 bytes`);
  }
  if (typeof manifest.envelope.summary !== 'string'
      || Array.from(manifest.envelope.summary).length > SUMMARY_MAX_CHARS) {
    fail('INVALID_ARTIFACT', 'role artifact envelope summary exceeds the 500-character bound');
  }
  const expectedSchema = role === 'drift-check' ? DRIFT_ENVELOPE_SCHEMA : REPAIR_ENVELOPE_SCHEMA;
  if (manifest.envelope.schema !== expectedSchema
      || manifest.envelope.version !== ENVELOPE_VERSION
      || manifest.envelope.role !== role
      || manifest.envelope.ticket !== metadata.ticket
      || manifest.envelope.subject !== metadata.ticket) {
    fail('INVALID_ARTIFACT', 'role artifact envelope does not describe the authenticated role result');
  }
  if (!object(manifest.envelope.evidence_index)
      || !object(manifest.envelope.evidence_index_ref)
      || !object(manifest.envelope.findings_index)
      || !object(manifest.envelope.findings_index_ref)
      || stable(manifest.envelope.evidence_index) !== stable(manifest.envelope.evidence_index_ref)
      || stable(manifest.envelope.findings_index) !== stable(manifest.envelope.findings_index_ref)) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'role artifact index references disagree');
  }
  const evidence = expectedRoleReference(
    fsApi,
    worktree,
    dispatchId,
    producerEvidenceName(role),
    manifest.files.evidence,
    'producer evidence',
    ARCHIVE_MAX_BYTES,
  );
  const findings = expectedRoleReference(
    fsApi,
    worktree,
    dispatchId,
    FINDINGS_NAME,
    manifest.files.findings,
    'role findings',
  );
  if (manifest.envelope.evidence_index.sha256 !== evidence.sha256
      || manifest.envelope.evidence_index.bytes !== evidence.bytes
      || manifest.envelope.findings_index.sha256 !== findings.sha256
      || manifest.envelope.findings_index.bytes !== findings.bytes) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'role artifact index does not match complete archived bytes');
  }
  let result;
  try {
    result = JSON.parse(findings.content.toString('utf8'));
  } catch (error) {
    fail('INVALID_ARTIFACT', `archived role findings are not valid JSON: ${error.message}`);
  }
  const data = validateRoleResult(result, role, metadata, input);
  if (role === 'ci-fix' || role === 'review-fix') {
    if (manifest.envelope.status !== data.status
        || manifest.envelope.pushed !== data.pushed
        || manifest.envelope.pr !== data.pr
        || manifest.envelope.notes !== capSummary(data.notes)
        || manifest.envelope.hypothesis !== capSummary(data.hypothesis)) {
      fail('ARTIFACT_DIGEST_MISMATCH', 'repair envelope does not match its complete result');
    }
  } else if (manifest.envelope.verdict !== data.verdict
      || manifest.envelope.moved_count !== data.moved_count
      || manifest.envelope.reuse_candidates_count !== data.reuse_candidates_count
      || manifest.envelope.evidence_count !== data.evidence_count
      || !object(manifest.envelope.integration_base)
      || manifest.envelope.integration_base.ref !== identity.base
      || manifest.envelope.integration_base.commit !== recordedBase.commit
      || manifest.envelope.integration_base.tree !== recordedBase.tree) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'drift envelope does not match its complete findings or base');
  }
  if (input.artifactDigest !== undefined && input.artifact_digest !== undefined
      && input.artifactDigest !== input.artifact_digest) {
    fail('INVALID_ARTIFACT', 'conflicting artifact digest arguments');
  }
  const expectedDigest = input.artifactDigest || input.artifact_digest;
  const actualDigest = digest(manifestBytes);
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
    fail('INVALID_ARTIFACT', 'role artifact validation requires the expected 64-character manifest digest');
  }
  if (expectedDigest !== actualDigest) {
    fail('ARTIFACT_DIGEST_MISMATCH', 'role artifact manifest digest does not match the validated bytes', {
      expected: expectedDigest,
      actual: actualDigest,
    });
  }
  const base = {
    schema: ROLE_ARTIFACT_SCHEMA,
    artifact_kind: manifest.artifact_kind,
    artifact_ref: manifestResolved,
    artifact_path: manifestResolved,
    artifactRef: manifestResolved,
    artifact_digest: actualDigest,
    artifactDigest: actualDigest,
    envelope: manifest.envelope,
    manifest,
    evidence_index: manifest.envelope.evidence_index,
    evidenceIndex: manifest.envelope.evidence_index,
    findings_index: manifest.envelope.findings_index,
    findingsIndex: manifest.envelope.findings_index,
    files: Object.freeze({
      evidence: Object.freeze({ ...evidence, content: evidence.content.toString('utf8') }),
      findings: Object.freeze({ ...findings, content: findings.content.toString('utf8') }),
    }),
    evidence: evidence.content.toString('utf8'),
    findings: result,
    evidencePath: evidence.path,
    findingsPath: findings.path,
    role,
    ticket: metadata.ticket,
    ...(manifest.pr === undefined ? {} : { pr: manifest.pr }),
    head: manifest.head,
    producer_head: manifest.head,
    base: manifest.base,
    integration_base: manifest.integration_base,
    historical,
  };
  return Object.freeze(base);
}

function validateRole(value, options) {
  const input = normalizeCall(value, options);
  // The executor's original fixed-path contract stays byte-for-byte compatible.
  // Role artifacts are selected explicitly by their authenticated repair/drift
  // role, so a caller cannot turn an executor manifest into a repair result by
  // supplying a result-shaped object later.
  const role = input.role;
  if (JUDGMENT_ROLES.has(role)) return validateJudgmentManifest(input);
  if (!REPAIR_ROLES.has(role) && role !== 'drift-check') return validateExecutor(input);
  return validateRoleManifest(input);
}

function seal(value, options) {
  const input = normalizeCall(value, options);
  const role = input.role;
  if (JUDGMENT_ROLES.has(role)) return sealJudgment(input);
  if (!REPAIR_ROLES.has(role) && role !== 'drift-check') return sealExecutor(input);
  return sealRole(input);
}

function readRole(value, options) {
  const input = normalizeCall(value, options);
  const validated = validateRole(input);
  if (!REPAIR_ROLES.has(validated.role) && validated.role !== 'drift-check' && !JUDGMENT_ROLES.has(validated.role)) {
    return readExecutor(input);
  }
  const hasRange = input.evidenceRange !== undefined || input.evidence_range !== undefined;
  const requested = range(input.evidenceRange || input.evidence_range);
  if (hasRange && !requested) fail('INVALID_INPUT', 'evidence range must contain two non-negative integer offsets');
  if (!requested) {
    return validated;
  }
  const targeted = Object.freeze({
    schema: validated.schema,
    artifact_kind: validated.artifact_kind,
    artifact_ref: validated.artifact_ref,
    artifact_path: validated.artifact_path,
    artifact_digest: validated.artifact_digest,
    envelope: validated.envelope,
    manifest: validated.manifest,
    evidence_index: validated.evidence_index,
    evidenceIndex: validated.evidenceIndex,
    findings_index: validated.findings_index,
    findingsIndex: validated.findingsIndex,
    files: Object.freeze({
      evidence: Object.freeze({
        path: validated.files.evidence.path,
        bytes: validated.files.evidence.bytes,
        sha256: validated.files.evidence.sha256,
      }),
      findings: Object.freeze({
        path: validated.files.findings.path,
        bytes: validated.files.findings.bytes,
        sha256: validated.files.findings.sha256,
      }),
    }),
    role: validated.role,
    ticket: validated.ticket,
    ...(validated.subject === undefined ? {} : { subject: validated.subject }),
    ...(validated.phase === undefined ? {} : { phase: validated.phase }),
    ...(validated.pr === undefined ? {} : { pr: validated.pr }),
    head: validated.head,
    producer_head: validated.producer_head,
    base: validated.base,
    integration_base: validated.integration_base,
    historical: validated.historical,
    evidence_range: Object.freeze({
      start: requested[0],
      end: requested[1],
      content: Array.from(validated.evidence).slice(requested[0], requested[1]).join(''),
    }),
  });
  return targeted;
}

function read(value, options) {
  const input = normalizeCall(value, options);
  if (REPAIR_ROLES.has(input.role) || input.role === 'drift-check' || JUDGMENT_ROLES.has(input.role)) return readRole(input);
  return readExecutor(input);
}

// Keep the original public names stable while routing explicit repair, drift,
// and judgment roles through their manifest-backed validators.
const validate = validateRole;

function parseArgs(argv) {
  const command = argv[0] || 'help';
  const values = {};
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith('--')) fail('INVALID_INPUT', `unknown argument ${token}`);
    const key = token.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (key === 'help') { values.help = true; continue; }
    if (key === 'historical') {
      values.historical = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) fail('INVALID_INPUT', `missing value for --${key}`);
    values[key] = value;
    index++;
  }
  return { command, values };
}

function required(values, name) {
  if (typeof values[name] !== 'string' || values[name].trim() === '') fail('INVALID_INPUT', `--${name} is required`);
  return values[name];
}

// CLI stdout is an orchestration channel. Keep it to references and bounded
// metadata; complete documents are returned only to an explicit --*-out file,
// while an evidence range is an explicitly bounded exception.
function cliValue(value) {
  if (!object(value)) return value;
  const output = { ...value };
  if (object(value.files)) {
    output.files = Object.fromEntries(Object.entries(value.files).map(([name, file]) => {
      if (!object(file)) return [name, file];
      const { content: ignoredContent, ...reference } = file;
      return [name, reference];
    }));
  }
  delete output.pr_body;
  delete output.evidence;
  delete output.findings;
  return output;
}

function cli(argv) {
  const { command, values } = parseArgs(argv);
  if (command === 'help' || values.help) {
    process.stdout.write('usage: role-artifact.cjs <prepare|seal|validate|read> --worktree PATH [--role ROLE] [--base REF --boundary-store PATH --dispatch-id ID] [--phase PHASE --ticket-set-file PATH --evidence-path PATH] [options]\n');
    return 0;
  }
  if (command === 'prepare') {
    const prepared = prepareRoleArtifact({
      worktreePath: required(values, 'worktree'),
      role: required(values, 'role'),
      ...(values.boundaryStore ? { boundaryStore: values.boundaryStore } : {}),
      ...(values.artifactDigest ? { artifactDigest: values.artifactDigest } : {}),
      ...(values.phase ? { phase: values.phase } : {}),
      ...(values.evidencePath ? { evidencePath: values.evidencePath } : {}),
    });
    process.stdout.write(`${JSON.stringify(cliValue(prepared))}\n`);
    return 0;
  }
  const common = {
    worktreePath: required(values, 'worktree'),
    base: required(values, 'base'),
    boundaryStore: required(values, 'boundaryStore'),
    dispatchId: required(values, 'dispatchId'),
    ...(values.role ? { role: values.role } : {}),
    ...(values.ticket ? { ticket: values.ticket } : {}),
    ...(values.pr ? { pr: Number(values.pr) } : {}),
    ...(values.branch ? { branch: values.branch } : {}),
    ...(values.planPath ? { planPath: values.planPath } : {}),
    ...(values.phase ? { phase: values.phase } : {}),
    ...(values.evidencePath ? { evidencePath: values.evidencePath } : {}),
    ...(values.attempt ? { attempt: Number(values.attempt) } : {}),
    ...(values.historical ? { historical: true } : {}),
  };
  if (values.ticketSetFile) {
    try {
      common.ticketSet = JSON.parse(fs.readFileSync(values.ticketSetFile, 'utf8'));
    } catch (error) {
      fail('INVALID_INPUT', `--ticket-set-file could not be read: ${error.message}`);
    }
  }
  let value;
  if (command === 'seal') {
    const resultFile = required(values, 'resultFile');
    let result;
    try {
      result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    } catch (error) {
      fail('INVALID_INPUT', `--result-file could not be read: ${error.message}`);
    }
    value = seal({ ...common, result });
  } else if (command === 'validate') {
    value = validate({
      ...common,
      ...(values.expectedBaseCommit ? { expectedBaseCommit: values.expectedBaseCommit } : {}),
      ...(values.artifact ? { artifactPath: values.artifact } : {}),
      ...(values.artifactDigest ? { artifactDigest: values.artifactDigest } : {}),
    });
  } else if (command === 'read') {
    if ((values.evidenceStart === undefined) !== (values.evidenceEnd === undefined)) {
      fail('INVALID_INPUT', '--evidence-start and --evidence-end must be provided together');
    }
    value = read({
      ...common,
      ...(values.expectedBaseCommit ? { expectedBaseCommit: values.expectedBaseCommit } : {}),
      ...(values.artifact ? { artifactPath: values.artifact } : {}),
      ...(values.artifactDigest ? { artifactDigest: values.artifactDigest } : {}),
      ...(values.evidenceStart !== undefined || values.evidenceEnd !== undefined
        ? { evidenceRange: [Number(values.evidenceStart), Number(values.evidenceEnd)] } : {}),
    });
    if (values.prBodyOut) {
      if (value.pr_body === undefined) fail('INVALID_INPUT', '--pr-body-out cannot be combined with an evidence range');
      fs.writeFileSync(values.prBodyOut, value.pr_body, 'utf8');
    }
    if (values.evidenceOut) {
      const evidence = value.evidence === undefined
        ? value.evidence_range && value.evidence_range.content
        : value.evidence;
      if (evidence === undefined) fail('INVALID_INPUT', '--evidence-out could not find a validated evidence snapshot');
      fs.writeFileSync(values.evidenceOut, evidence, 'utf8');
    }
    if (values.findingsOut) {
      if (value.findings === undefined) fail('INVALID_INPUT', '--findings-out requires a full read without an evidence range');
      fs.writeFileSync(values.findingsOut, `${JSON.stringify(value.findings, null, 2)}\n`, 'utf8');
    }
  } else {
    fail('INVALID_INPUT', `unknown role-artifact command ${command}`);
  }
  process.stdout.write(`${JSON.stringify(cliValue(value))}\n`);
  return 0;
}

module.exports = Object.freeze(Object.assign(Object.create(null), {
  withoutHostTicketSet,
  codeReviewPlanningContext,
  ROLE_ARTIFACT_SCHEMA,
  ENVELOPE_SCHEMA,
  ENVELOPE_MAX_BYTES,
  SUMMARY_MAX_CHARS,
  MANIFEST_NAME,
  PR_BODY_NAME,
  EVIDENCE_NAME,
  REPAIR_EVIDENCE_NAME,
  DRIFT_EVIDENCE_NAME,
  ARTIFACT_ARCHIVE_DIR,
  registerPlanningContainmentBaseline,
  readPlanningContainmentBaseline,
  authenticateArchitectureSources,
  architectureSourceIdentity,
  assertArchivePin,
  archiveAuthorityNamespace,
  archiveAuthorityDirectory,
  authenticatedArchivePins,
  currentArchitectureVerdict,
  currentCodeReviewVerdict,
  codeReviewPlanningReference,
  priorCodeReviewVerdicts,
  assertArchiveInventory,
  historicalBookkeepingPins,
  provenanceFindings,
  provenanceInert,
  trustedBookkeepingMutation,
  prepareRoleArtifact,
  inspectExecutorOutput,
  sealRole,
  sealJudgment,
  validateJudgmentManifest,
  validateRole,
  validateDriftResult,
  seal,
  validate,
  read,
}));

if (require.main === module) {
  try {
    process.exitCode = cli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: {
      name: error.name,
      code: error.code || 'ARTIFACT_FAILURE',
      message: error.message,
    } })}\n`);
    process.exitCode = 1;
  }
}
