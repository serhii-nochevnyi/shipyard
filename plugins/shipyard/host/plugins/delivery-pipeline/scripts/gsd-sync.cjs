#!/usr/bin/env node
'use strict';

// Publish the Shipyard execution graph as a native GSD read model.
//
// This is deliberately local-only. GitHub/Jira state is observed by the
// delivery loop and recorded in .planning/graph; this command never makes a
// network request and never treats a missing observation as a green result.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseFrontmatter } = require('./frontmatter.cjs');
const { withLock, writeAtomic, lockDirFor } = require('./lock.cjs');
const { deadlineError, withDeadlineLock } = require('./command-runner.cjs');
const { resolveGraphDir } = require('./graph-dir.cjs');

const SYNC_VERSION = '1';
const ROADMAP_BEGIN = '<!-- shipyard:gsd-sync:begin -->';
const ROADMAP_END = '<!-- shipyard:gsd-sync:end -->';
const FILE_MARKER = 'shipyard:gsd-sync generated';
function graphSelector(argv) {
  const index = argv.indexOf('--graph');
  if (argv.some((token) => token.startsWith('--graph=')) || index !== argv.lastIndexOf('--graph')) {
    throw new CliError('use a single --graph <directory> selector');
  }
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value?.trim() || value.trimStart().startsWith('-')) {
    throw new CliError('--graph requires a directory');
  }
  return value;
}

function resolveSyncGraph(argv) {
  const explicit = graphSelector(argv);
  const { dir, how } = resolveGraphDir(argv);
  try {
    const real = fs.realpathSync(dir);
    if (explicit && (!fs.statSync(real).isDirectory() || !fs.statSync(path.join(real, 'tickets.json')).isFile())) {
      throw new Error('not a ticket graph directory');
    }
    return { dir: real, how };
  } catch (error) {
    if (explicit) throw new CliError(`--graph cannot select ${dir}: ${error.message}`);
    return { dir, how };
  }
}

function projectPaths(graphDir) {
  const root = path.resolve(graphDir, '..', '..');
  const planning = path.join(root, '.planning');
  return {
    root, planning, graphDir,
    phases: path.join(planning, 'phases'),
    roadmap: path.join(planning, 'ROADMAP.md'),
  };
}

function pad(n) {
  const raw = String(n ?? '').trim();
  if (!/^\d+$/.test(raw)) return raw;
  const s = String(Number(raw));
  return s.length >= 2 ? s : `0${s}`;
}

function phaseKey(value) {
  const s = String(value ?? '').trim();
  const m = s.match(/^(?:phase[-_ ]*)?(\d+)/i);
  return m ? String(Number(m[1])) : s;
}

function phaseNumber(value) {
  const key = phaseKey(value);
  return /^\d+$/.test(key) ? Number(key) : null;
}

function canonicalTicket(value, phase = null) {
  if (value == null) return null;
  let s = String(value).trim();
  if (!s) return null;
  if (/^t-/i.test(s)) s = s.slice(2);
  else if (/^\d+$/.test(s) && phase != null) s = `${phase}-${s}`;
  const parts = s.split('-').filter(Boolean).map((part) =>
    /^\d+$/.test(part) ? pad(Number(part)) : part.toUpperCase(),
  );
  return parts.length ? `T-${parts.join('-')}` : null;
}

function slugify(value, max = 64) {
  const translit = {
    а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ie', ж: 'zh',
    з: 'z', и: 'y', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n',
    о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
    ч: 'ch', ш: 'sh', щ: 'shch', ь: '', ю: 'iu', я: 'ia', ы: 'y', э: 'e',
    ё: 'e', ъ: '',
  };
  return String(value || '').toLowerCase().split('')
    .map((c) => translit[c] || c).join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

function readText(root, file, { required = false } = {}) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    // Optional inputs are absent only when the path does not exist. An
    // unreadable source must fail closed instead of becoming a pending
    // projection that looks valid to a lifecycle gate.
    if (error && error.code === 'ENOENT' && !required) return null;
    throw new Error(`cannot read ${posixRelative(root, file)}: ${error.message}`);
  }
}

function readJson(root, file) {
  const raw = readText(root, file);
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid JSON in ${posixRelative(root, file)}: ${error.message}`);
  }
}

function hasDeliveryMarker(raw) {
  const text = String(raw);
  const frontmatter = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  // A truncated plan has no closing fence, so keep the raw fallback: the
  // synchronizer must remain applicable and report malformed source instead of
  // silently becoming an ordinary GSD project. For a complete plan, inspect
  // only frontmatter so prose mentioning `delivery:` stays inert.
  return /^\s*delivery\s*:/m.test(frontmatter ? frontmatter[1] : text);
}

function posixRelative(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function isoDate(value, fallback = new Date().toISOString()) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : fallback;
}

function dateOnly(value, fallback = new Date().toISOString()) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : fallback;
}

function stripRoadmapProjection(text) {
  return String(text).replace(
    new RegExp(`${escapeRegExp(ROADMAP_BEGIN)}[\\s\\S]*?${escapeRegExp(ROADMAP_END)}\\n?`, 'g'),
    '',
  );
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function marker(fingerprint) {
  return `<!-- ${FILE_MARKER}; sync-version: ${SYNC_VERSION}; source fingerprint: ${fingerprint} -->`;
}

function hasMarker(text, file = null) {
  const lines = String(text).split(/\r?\n/);
  const markerLine = /^\s*(?:#\s+)?(?:<!--\s*)?shipyard:gsd-sync generated;\s*sync-version:\s*\d+;\s*source fingerprint:\s*[0-9a-f]+\s*(?:-->)?\s*$/;
  // State, summaries, UAT, and verification use a YAML frontmatter marker on
  // line 2. REQUIREMENTS.md is markdown-only and uses line 3 after its title.
  if (file && path.basename(file) === 'REQUIREMENTS.md') return markerLine.test(lines[2] || '');
  if (file) return markerLine.test(lines[1] || '');
  return markerLine.test(lines[1] || '') || markerLine.test(lines[2] || '');
}

function normalizeForHash(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// delivery-state.json is both a durable observation cache and a heartbeat
// record. The projection reads only the ticket status, PR number, completion
// timestamp and the status clock when it is the activity fallback;
// merge_state, review_decision, checks, head_sha, behind_by and the other live
// GitHub fields are consumed by the delivery board but never rendered into
// native GSD artifacts. Hash the exact stable view the projection consumes so
// a babysit heartbeat does not make every native file stale while still making
// every visible delivery change invalidate it.
function stablePlanFacts(state, plan) {
  const entry = state && typeof state === 'object' ? state[plan.ticket] : null;
  const mergedAt = entry && (entry.mergedAt || entry.merged_at
    || (entry.status === 'merged' ? entry.since : null));
  return {
    ticket: plan.ticket,
    status: deliveryStatus(entry),
    pr: entry && entry.pr !== undefined ? entry.pr : null,
    merged_at: mergedAt || null,
    since: mergedAt ? null : (entry && entry.since !== undefined ? entry.since : null),
  };
}

function deliveryStateProjection(state, plans) {
  return JSON.stringify(plans.map((plan) => stablePlanFacts(state, plan))
    .sort((a, b) => a.ticket.localeCompare(b.ticket)));
}

function scalar(value) {
  return value === undefined || value === null ? null : value;
}

function receiptProjection(record, observations) {
  const run = record && record.run && typeof record.run === 'object' ? record.run : {};
  const direct = [record && record.receipt, record && record.application_receipt, run.receipt, run.application_receipt]
    .filter((value) => value && typeof value === 'object');
  const rows = observations.filter((row) => row && row.dispatch_id);
  const dispatchIds = [...new Set([
    ...direct.map((receipt) => receipt.dispatch_id).filter(Boolean),
    ...rows.map((row) => row.dispatch_id),
  ])].sort();
  const verified = direct.some((receipt) => receipt.compliance === 'verified')
    || rows.some((row) => row.receipt_status === 'verified');
  return {
    status: verified ? 'verified' : direct.length || rows.length ? 'unverified' : 'missing',
    dispatch_ids: dispatchIds,
  };
}

function stableObservation(row) {
  const receipt = row && (row.receipt || row.application_receipt);
  const receiptStatus = receipt && receipt.compliance === 'verified' ? 'verified' : receipt ? 'unverified' : 'missing';
  const completion = row && row.completion_status ? row.completion_status : null;
  const usageStatus = row && row.usage_status
    ? row.usage_status
    : completion && completion !== 'unknown' ? 'complete' : 'incomplete';
  return {
    observation_id: scalar(row && row.observation_id),
    revision: scalar(row && row.revision),
    run_id: scalar(row && row.run_id),
    dispatch_id: scalar(row && row.dispatch_id),
    runtime: scalar(row && row.runtime),
    provider: scalar(row && row.provider),
    receipt_status: receiptStatus,
    completion_status: completion,
    usage_status: usageStatus,
    observed_model: scalar(row && row.observed_model),
    observed_effort: scalar(row && row.observed_effort),
  };
}

function controllerStateProjection(store, usageRows = []) {
  const rows = objectOrNull(store) && objectOrNull(store.runs) ? Object.values(store.runs) : [];
  const observations = usageRows.map(stableObservation).filter((row) => row.run_id || row.dispatch_id);
  const byRun = new Map();
  for (const row of observations) {
    if (!row.run_id) continue;
    if (!byRun.has(row.run_id)) byRun.set(row.run_id, []);
    byRun.get(row.run_id).push(row);
  }
  const runs = rows.map((record) => {
    const run = record && record.run && typeof record.run === 'object' ? record.run : record || {};
    const runId = scalar(run.run_id || record.run_id);
    const runObservations = byRun.get(runId) || [];
    const retry = record && record.retry && typeof record.retry === 'object' ? record.retry : {};
    const checkpoint = record && record.checkpoint && typeof record.checkpoint === 'object' ? record.checkpoint : null;
    const successor = record && record.successor && typeof record.successor === 'object' ? record.successor : null;
    const runtime = run.runtime && typeof run.runtime === 'object' ? run.runtime : {};
    const dispatch = run.dispatch && typeof run.dispatch === 'object' ? run.dispatch : {};
    const repository = run.repository && typeof run.repository === 'object' ? run.repository : {};
    const phase = run.phase && typeof run.phase === 'object' ? run.phase : {};
    const ticket = run.ticket && typeof run.ticket === 'object' ? run.ticket : {};
    const revision = run.state_revision && typeof run.state_revision === 'object'
      ? run.state_revision.value : scalar(run.state_revision);
    return {
      run_id: runId,
      repository_id: scalar(repository.repository_id || repository.id),
      phase: scalar(phase.phase || phase.number || run.phase),
      ticket: scalar(ticket.ticket || ticket.id || run.ticket),
      state: scalar(run.state),
      wait_kind: scalar(run.wait_kind),
      state_revision: revision,
      runtime: scalar(runtime.runtime || run.runtime),
      provider: scalar(runtime.provider),
      dispatch_id: scalar(dispatch.dispatch_id || dispatch.id),
      model: scalar(dispatch.model),
      effort: scalar(dispatch.effort),
      retry: {
        attempts: scalar(retry.attempts),
        max_attempts: scalar(retry.max_attempts),
        state: scalar(retry.state),
        condition: scalar(retry.condition),
        exhausted: retry.exhausted === true,
      },
      checkpoint: checkpoint ? {
        checkpoint_id: scalar(checkpoint.checkpoint_id),
        state_revision: scalar(checkpoint.state_revision),
        acknowledged: checkpoint.acknowledged === true,
        successor_id: scalar(checkpoint.successor_id),
        resumed: Boolean(checkpoint.resumed_at),
      } : null,
      successor: successor ? {
        successor_id: scalar(successor.successor_id),
        status: scalar(successor.status),
      } : null,
      receipt: receiptProjection(record || {}, runObservations),
      usage: runObservations.map((row) => ({
        dispatch_id: row.dispatch_id,
        receipt_status: row.receipt_status,
        completion_status: row.completion_status,
        usage_status: row.usage_status,
        observed_model: row.observed_model,
        observed_effort: row.observed_effort,
      })).sort((a, b) => `${a.dispatch_id}`.localeCompare(`${b.dispatch_id}`)),
    };
  }).sort((a, b) => `${a.run_id}`.localeCompare(`${b.run_id}`));
  const knownRunIds = new Set(runs.map((run) => run.run_id));
  const unbound = observations.filter((row) => !knownRunIds.has(row.run_id)).sort((a, b) => `${a.dispatch_id}`.localeCompare(`${b.dispatch_id}`));
  return { version: 1, runs, observations: unbound };
}

function objectOrNull(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readUsageRows(root, file, metrics) {
  const raw = readText(root, file);
  if (raw == null) return [];
  const rows = raw.split(/\r?\n/).filter(Boolean);
  if (metrics) {
    metrics.gsd_usage_rows += rows.length;
    metrics.gsd_usage_bytes += Buffer.byteLength(raw);
  }
  return rows.map((line, index) => {
    try { return JSON.parse(line); } catch (error) {
      throw new Error(`invalid JSON in ${posixRelative(root, file)} at line ${index + 1}: ${error.message}`);
    }
  });
}

function sourceFingerprint(entries) {
  const hash = crypto.createHash('sha256');
  hash.update(`gsd-sync:${SYNC_VERSION}\n`);
  for (const [name, content] of entries) hash.update(`${name}\0${content}\0`);
  return hash.digest('hex');
}

function parseArgs(argv) {
  const graph = graphSelector(argv);
  const args = { check: false, json: false, phase: null, help: false, adoptNative: false, graph };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--check') args.check = true;
    else if (token === '--json') args.json = true;
    else if (token === '--adopt-native') args.adoptNative = true;
    else if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--graph') i += 1;
    else if (token === '--phase') {
      const value = argv[++i];
      if (!/^\d+$/.test(String(value || ''))) throw new CliError('--phase requires a numeric phase');
      args.phase = String(Number(value));
    } else if (token.startsWith('--phase=')) {
      const value = token.slice('--phase='.length);
      if (!/^\d+$/.test(value)) throw new CliError('--phase requires a numeric phase');
      args.phase = String(Number(value));
    } else {
      throw new CliError(`unknown argument: ${token}`);
    }
  }
  return args;
}

class CliError extends Error {}

function parseRoadmap(text) {
  const clean = stripRoadmapProjection(text);
  const requirements = [];
  let current = null;
  const flushRequirement = () => {
    if (!current) return;
    current.description = current.description.replace(/\s+/g, ' ').trim();
    requirements.push(current);
    current = null;
  };
  for (const line of clean.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+\*\*([A-Z][A-Z0-9]+-\d+)\*\*\s+[—-]\s+(.+)$/);
    if (match) {
      flushRequirement();
      current = { id: match[1], description: match[2].trim() };
      continue;
    }
    if (!current) continue;
    // A new heading, list item, or requirement metadata line ends the
    // description. Ordinary wrapped/indented prose remains part of it.
    if (/^\s*(?:#{1,6}\s|[-*]\s|\*\*Requirements\*\*)/.test(line)) {
      flushRequirement();
      continue;
    }
    if (line.trim()) current.description += ` ${line.trim()}`;
  }
  flushRequirement();

  const phases = [];
  let match;
  const phaseRe = /^###\s+Phase\s+(\d+)\s*:\s*(.+)$/gm;
  while ((match = phaseRe.exec(clean))) {
    phases.push({ number: Number(match[1]), title: match[2].trim() });
  }
  return { clean, requirements, phases };
}

function parsePhaseRequirements(cleanRoadmap, phaseNumberValue) {
  const start = cleanRoadmap.search(new RegExp(`^###\\s+Phase\\s+${phaseNumberValue}\\s*:`, 'm'));
  if (start < 0) return [];
  // @invariant: a phase section ends at the next phase heading of any number, or at a level 1-2 heading.
  const rest = cleanRoadmap.slice(start).split('\n').slice(1).join('\n');
  const next = rest.search(/^(?:#{1,2}\s|###\s+Phase\s+[\d.]+\s*:)/m);
  const section = next >= 0 ? rest.slice(0, next) : rest;
  const m = section.match(/\*\*Requirements\*\*\s*:\s*([^\n]+)/i);
  return m ? [...m[1].matchAll(/[A-Z][A-Z0-9]+-\d+/g)].map((x) => x[0]) : [];
}

function parseProjectCore(projectText) {
  const lines = String(projectText || '').split(/\r?\n/);
  const heading = lines.findIndex((line) => /^##\s+Core Value\s*$/i.test(line));
  if (heading >= 0) {
    const value = [];
    for (let i = heading + 1; i < lines.length && !/^##\s/.test(lines[i]); i += 1) {
      value.push(lines[i]);
    }
    const coreValue = value.join(' ').replace(/\s+/g, ' ').trim();
    if (coreValue) return coreValue;
  }
  return 'Maintain a truthful, resumable synchronization between Shipyard delivery and GSD.';
}

function listPhaseDirs(phasesDir) {
  if (!fs.existsSync(phasesDir)) return [];
  return fs.readdirSync(phasesDir).filter((name) => {
    try { return fs.statSync(path.join(phasesDir, name)).isDirectory(); } catch { return false; }
  }).sort();
}

function phaseDirFor(number, title, existingDirs) {
  const prefix = `${pad(number)}-`;
  const found = existingDirs.find((name) => name === String(number) || name.startsWith(prefix));
  return found || `${prefix}${slugify(title) || 'phase'}`;
}

function collectPlans({ root, phases }, existingDirs, deadline, metrics) {
  if (metrics) metrics.plan_scans += 1;
  const plans = [];
  const errors = [];
  let planFileCount = 0;
  let deliveryPlanFileCount = 0;
  for (const dirName of existingDirs) {
    const dir = path.join(phases, dirName);
    const planFiles = fs.readdirSync(dir).filter((name) => /-PLAN\.md$/.test(name)).sort();
    planFileCount += planFiles.length;
    for (const fileName of planFiles) {
      if (Date.now() >= deadline) throw deadlineError('GSD plan scan');
      if (metrics) metrics.plan_rows += 1;
      const file = path.join(dir, fileName);
      const raw = readText(root, file, { required: true });
      // Keep malformed Shipyard plans applicable so their parse error blocks
      // publication instead of making the synchronizer silently inert.
      const declaresDelivery = hasDeliveryMarker(raw);
      if (declaresDelivery) deliveryPlanFileCount += 1;
      const parsed = parseFrontmatter(raw);
      if (!parsed.data || parsed.errors.length) {
        errors.push(`${posixRelative(root, file)}: malformed frontmatter`);
        continue;
      }
      const fm = parsed.data;
      const phase = phaseNumber(fm.phase) ?? phaseNumber(dirName);
      const base = fileName.replace(/-PLAN\.md$/, '');
      const plan = String(fm.plan ?? base.split('-').slice(-1)[0]).trim();
      const delivery = fm.delivery && typeof fm.delivery === 'object' ? fm.delivery : {};
      if (Object.keys(delivery).length && !declaresDelivery) deliveryPlanFileCount += 1;
      const ticket = canonicalTicket(delivery.ticket, phase);
      if (phase == null || !ticket) {
        errors.push(`${posixRelative(root, file)}: missing phase or delivery.ticket`);
        continue;
      }
      plans.push({
        file,
        relativeFile: posixRelative(root, file),
        dirName,
        fileName,
        phase,
        plan: pad(plan),
        title: String(fm.title || base),
        ticket,
        requirements: Array.isArray(fm.requirements) ? fm.requirements.map(String) : [],
        files: Array.isArray(fm.files_modified) ? fm.files_modified.map(String) : [],
        raw,
        delivery,
      });
    }
  }
  return {
    plans: plans.sort((a, b) => a.phase - b.phase || a.plan.localeCompare(b.plan)),
    errors,
    planFileCount,
    deliveryPlanFileCount,
  };
}

function verificationEvidence(text, integrationStatus = 'pending') {
  if (!text) return { status: 'pending', reason: 'INTEGRATION.md is missing' };
  const lower = String(text).toLowerCase();
  const evidenceText = String(text).split(/\r?\n/)
    .filter((line) => !/verdict/i.test(line))
    .join('\n')
    // The command name `uat-passed` is not a result. Prevent its suffix from
    // satisfying the positive evidence token by itself.
    .replace(/\buat-passed\b/gi, 'uat-result');
  if (integrationStatus === 'needs-fix') {
    return { status: 'failed', reason: 'integration evidence records a finding or failed verdict' };
  }
  const verificationSignal = /\b(?:verification(?:\s+(?:evidence|rerun|commands|result))?|uat|test-fast|test-codex-shipyard|current-head\s+ci|ci)\b/i.test(evidenceText);
  if (/\b(?:verification|uat|test|ci)\b[^\n]{0,120}\b(?:failed|needs[- ]fix|error|red)\b/i.test(evidenceText)) {
    return { status: 'failed', reason: 'verification evidence records a failed check' };
  }
  const positiveSignal = /\b(?:passed|green|exit\s*0|successful|success|verified|no\s+unresolved)\b/i.test(evidenceText);
  if (verificationSignal && positiveSignal) {
    return { status: 'passed', reason: 'integration evidence records repository-local verification facts' };
  }
  return {
    status: 'pending',
    reason: lower.includes('verification')
      ? 'integration evidence has no positive repository-local verification result'
      : 'integration evidence has no verification evidence',
  };
}

function integrationStatus(text) {
  if (!text) {
    return {
      status: 'pending',
      reason: 'INTEGRATION.md is missing',
      verification: verificationEvidence(text),
    };
  }
  const lower = text.toLowerCase();
  // Historical integration reports may mention an earlier needs-fix round in
  // the body of a final passed review. Use the last explicit Verdict line as
  // the authority and only inspect the document preamble when no such line
  // exists; never downgrade a final pass because of retrospective prose.
  const verdictLines = String(text).split(/\r?\n/).filter((line) => /\bverdict\b/i.test(line));
  const explicit = verdictLines.length ? verdictLines[verdictLines.length - 1].toLowerCase() : '';
  if (/needs[- ]fix|gaps_found|failed/.test(explicit)) {
    return {
      status: 'needs-fix',
      reason: 'integration evidence records a finding or failed verdict',
      verification: verificationEvidence(text, 'needs-fix'),
    };
  }
  if (/\bpassed\b/.test(explicit)) {
    return {
      status: 'passed',
      reason: 'integration evidence records passed',
      verification: verificationEvidence(text, 'passed'),
    };
  }
  const preamble = lower.split(/\r?\n/).slice(0, 18).join('\n');
  if (/\bneeds[- ]fix\b|\bgaps_found\b|\bfailed\b/.test(preamble)) {
    return {
      status: 'needs-fix',
      reason: 'integration evidence records a finding or failed verdict',
      verification: verificationEvidence(text, 'needs-fix'),
    };
  }
  if (/\bpassed\b/.test(preamble)) {
    return {
      status: 'passed',
      reason: 'integration evidence records passed',
      verification: verificationEvidence(text, 'passed'),
    };
  }
  return {
    status: 'pending',
    reason: 'integration evidence has no explicit passed verdict',
    verification: verificationEvidence(text),
  };
}

function deliveryStatus(entry) {
  const status = entry && typeof entry.status === 'string' ? entry.status : 'pending';
  return ['pending', 'branched', 'pr-open', 'merged'].includes(status) ? status : 'unknown';
}

function phaseEvidence(phase, planRecords, integration) {
  const plans = planRecords.filter((record) => record.phase === phase.number);
  const merged = plans.filter((record) => record.delivery_status === 'merged').length;
  const incomplete = plans.filter((record) => record.delivery_status !== 'merged');
  const allMerged = plans.length > 0 && incomplete.length === 0;
  const verification = integration.verification || { status: 'pending', reason: 'verification evidence is missing' };
  let status = 'pending';
  let reason = 'phase has no complete integration evidence';
  if (integration.status === 'needs-fix') {
    status = 'gaps_found';
    reason = integration.reason;
  } else if (verification.status === 'failed') {
    status = 'gaps_found';
    reason = verification.reason;
  } else if (incomplete.length) {
    reason = `${incomplete.length} plan(s) are not merged`;
  } else if (allMerged && integration.status === 'passed' && verification.status === 'passed') {
    status = 'passed';
    reason = 'all plans are merged and integration and verification evidence passed';
  } else if (!plans.length) {
    reason = 'phase has no PLAN files yet';
  } else if (integration.status === 'passed' && verification.status !== 'passed') {
    reason = verification.reason;
  } else {
    reason = integration.reason;
  }
  return { plans, merged, allMerged, status, reason, integration, verification };
}

function checkSource({ roadmapText, roadmapInfo, projectText, plans, planErrors, graph, state, front }) {
  const blockers = [...planErrors];
  const undeclaredPhases = new Map();
  if (!graph || typeof graph !== 'object' || !graph.tickets || typeof graph.tickets !== 'object') {
    blockers.push('tickets.json is missing a tickets mapping');
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) blockers.push('delivery-state.json must be an object');
  if (!roadmapText) blockers.push('ROADMAP.md is missing');
  if (!projectText) blockers.push('PROJECT.md is missing');
  if (!roadmapInfo.phases.length) blockers.push('ROADMAP.md has no ### Phase declarations');
  if (!plans.length) blockers.push('no *-PLAN.md files found under .planning/phases');
  if (front != null && typeof front !== 'object') blockers.push('delivery-front.json must be an object');

  const graphTickets = graph && graph.tickets && typeof graph.tickets === 'object' ? graph.tickets : {};
  const stateEntries = state && typeof state === 'object' && !Array.isArray(state) ? state : null;
  const seen = new Set();
  for (const plan of plans) {
    if (seen.has(plan.ticket)) blockers.push(`${plan.relativeFile}: duplicate ticket ${plan.ticket}`);
    seen.add(plan.ticket);
    if (!graphTickets[plan.ticket]) blockers.push(`${plan.ticket}: PLAN is absent from tickets.json`);
    if (stateEntries && !Object.prototype.hasOwnProperty.call(stateEntries, plan.ticket)) {
      blockers.push(`${plan.ticket}: delivery-state.json has no observation`);
    } else if (stateEntries) {
      const observation = stateEntries[plan.ticket];
      if (!observation || typeof observation !== 'object' || Array.isArray(observation) || typeof observation.status !== 'string') {
        blockers.push(`${plan.ticket}: delivery-state.json has no valid status observation`);
      }
    }
    if (!roadmapInfo.phases.some((phase) => phase.number === plan.phase)) {
      undeclaredPhases.set(plan.phase, (undeclaredPhases.get(plan.phase) || 0) + 1);
    }
  }
  for (const id of Object.keys(graphTickets)) {
    if (!seen.has(id) && /^T-\d{2}-\d{2}/.test(id)) blockers.push(`${id}: graph ticket has no matching PLAN.md`);
  }
  const warnings = [...undeclaredPhases.entries()]
    .sort(([left], [right]) => left - right)
    .map(([phase, count]) => `phase ${phase}: ${count} plan(s) not declared in ROADMAP.md`);
  return { blockers, warnings };
}

const summaryPath = (plan) => path.join(path.dirname(plan.file), plan.fileName.replace(/-PLAN\.md$/, '-SUMMARY.md'));

// @security: a summary records a merge only when it is exactly what renderSummary writes for the facts it states.
function recordedMerge(root, plan) {
  const file = summaryPath(plan);
  const text = readText(root, file);
  if (text == null || !hasMarker(text, file)) return null;
  const field = (pattern) => (text.match(pattern) || [])[1] || null;
  const digits = field(/^- PR: #(\d+)\r?$/m);
  const pr = digits && Number(digits);
  const completed = field(/^completed: (\d{4}-\d{2}-\d{2})\r?$/m);
  const rendered = renderSummary({
    ...plan,
    title: field(/^# Phase \d+: (.*) — Delivery Projection\r?$/m),
    delivery_status: 'merged',
    delivery: { pr },
    merged_at: completed,
  }, field(/source fingerprint: ([0-9a-f]+)/));
  return normalizeForHash(text) === rendered ? { text, pr, completed } : null;
}

// @contract: true only when a plan in these phase directories has a summary that recordedMerge accepts.
function phaseHasRecordedMerge(root, phaseDirs) {
  const paths = { root, phases: path.join(root, '.planning', 'phases') };
  return collectPlans(paths, phaseDirs, Infinity).plans.some((plan) => recordedMerge(root, plan) !== null);
}

// @invariant: missing merge facts come from the recorded summary; a PR in another status or number replaces it.
function effectiveObservation(entry, record) {
  const observed = { entry, keptSummary: null };
  if (!record) return observed;
  const merged = entry.status === 'merged';
  const pr = entry.pr || null;
  if (pr && (!merged || (record.pr && Number(pr) !== record.pr))) return observed;
  const mergedAt = merged ? entry.mergedAt || entry.merged_at || entry.since : null;
  if (merged && (pr || !record.pr) && (mergedAt || !record.completed)) return observed;
  return {
    entry: { ...entry, status: 'merged', pr: pr || record.pr, merged_at: mergedAt || record.completed, mergedAt: undefined, since: undefined },
    keptSummary: record.text,
  };
}

function effectiveObservations(root, plans, state) {
  const effective = { ...state };
  const keptSummaries = new Map();
  for (const plan of plans) {
    const entry = state[plan.ticket];
    if (!entry || typeof entry.status !== 'string') continue;
    const { entry: next, keptSummary } = effectiveObservation(entry, recordedMerge(root, plan));
    effective[plan.ticket] = next;
    if (keptSummary !== null) keptSummaries.set(plan.ticket, keptSummary);
  }
  return { state: effective, keptSummaries };
}

function makePlanRecords(plans, state) {
  return plans.map((plan) => {
    const entry = state[plan.ticket] || { status: 'pending' };
    return {
      ...plan,
      delivery_status: deliveryStatus(entry),
      delivery: entry,
      merged_at: entry.mergedAt || entry.merged_at || (entry.status === 'merged' ? entry.since : null),
    };
  });
}

function phaseNameMap(roadmapInfo, existingDirs) {
  return roadmapInfo.phases.map((entry) => ({
    ...entry,
    dirName: phaseDirFor(entry.number, entry.title, existingDirs),
  }));
}

function requirementsPhaseMap(roadmapInfo, phases) {
  const phaseForRequirement = new Map();
  for (const phase of phases) {
    for (const req of parsePhaseRequirements(roadmapInfo.clean, phase.number)) phaseForRequirement.set(req, phase.number);
  }
  return phaseForRequirement;
}

const REQUIREMENTS_HEADING = '### Delivery and workflow integrity';
const REQUIREMENT_ROW = /^(\s*-\s+)\[([ xX])\]\s+\*\*([A-Z][A-Z0-9]+-\d+)\*\*/;
const TRACE_ROW = /^\s*\|\s*([A-Z][A-Z0-9]+-\d+)\s*\|/;
const NEW_BLOCK = /^(?:\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|[|>]|<!--|```|---)|\*\*[^*]+:\*\*)/;
const REQUIREMENTS_TEMPLATE = [
  '# Requirements: shipyard', '', '', '', '**Defined:** 2026-09-10', '**Core Value:**', '',
  '## v1 Requirements', '', REQUIREMENTS_HEADING, '',
  '## Out of Scope', '', '| Feature | Reason |', '|---|---|',
  '| External tracker or GitHub mutation | The projection is local-only. |',
  '| Historical evidence fabrication | Missing or failed integration remains visible. |', '',
  '## Traceability', '', '| Requirement | Phase | Status |', '|---|---|---|', '',
  '**Coverage:**', '- v1 requirements:', '- Mapped to phases:', '- Unmapped:', '',
  '---', '*Requirements generated by Shipyard GSD synchronization.*', '',
].join('\n');

function requirementRows(roadmapInfo, phases, evidenceByPhase) {
  const phaseForRequirement = requirementsPhaseMap(roadmapInfo, phases);
  const unique = roadmapInfo.requirements.filter((req, i, all) => all.findIndex((other) => other.id === req.id) === i);
  return unique.map((req) => {
    const number = phaseForRequirement.get(req.id);
    const evidence = number == null ? null : evidenceByPhase.get(number);
    const open = evidence && evidence.status === 'gaps_found' ? 'Blocked' : 'In Progress';
    return {
      id: req.id,
      description: req.description,
      phase: number == null ? 'Unmapped' : `Phase ${number}`,
      status: !evidence ? 'Pending' : evidence.status === 'passed' ? 'Complete' : open,
    };
  });
}

const requirementLine = (row, checked, prefix = '- ') => `${prefix}[${checked ? 'x' : ' '}] **${row.id}**: ${row.description}`;
const traceLine = (row, status) => `| ${row.id} | ${row.phase} | ${status} |`;

function lastInSection(lines, heading, pattern) {
  const start = lines.indexOf(heading);
  let last = start;
  for (let i = start + 1; start >= 0 && i < lines.length && !lines[i].startsWith('#'); i += 1) {
    if (pattern.test(lines[i])) last = i;
  }
  return last;
}

const insertAfter = (lines, index, added) => lines.splice(index < 0 ? lines.length : index + 1, 0, ...added);

function traceRows(lines) {
  const start = lines.indexOf('## Traceability');
  const found = [];
  for (let i = start + 1; start >= 0 && i < lines.length && !/^#{1,2}\s/.test(lines[i]); i += 1) {
    const match = lines[i].match(TRACE_ROW);
    if (match) found.push({ index: i, id: match[1], cells: lines[i].split(/(?<!\\)\|/) });
  }
  return found;
}

function mergeRequirement(lines, index, item, row) {
  const [matched, prefix, box] = item;
  let end = index + 1;
  while (end < lines.length && lines[end].trim() && !NEW_BLOCK.test(lines[end])) end += 1;
  const body = lines.slice(index, end).join(' ').slice(matched.length).replace(/\s+/g, ' ').trim();
  const checked = box !== ' ' || row.status === 'Complete';
  if (body !== `: ${row.description}`) lines.splice(index, end - index, requirementLine(row, checked, prefix));
  else if (checked && box === ' ') lines[index] = lines[index].replace('[ ]', '[x]');
}

function mergeTraceRow(cells, row) {
  const next = [...cells];
  const status = (next[3] || '').trim() === 'Complete' ? 'Complete' : row.status;
  for (const [at, value] of [[2, row.phase], [3, status]]) {
    if ((next[at] || '').trim() !== value) next[at] = ` ${value} `;
  }
  if (next.length < 5) next.push('');
  return next.join('|');
}

function updateCoverage(lines) {
  const ids = new Set(lines.map((line) => (line.match(REQUIREMENT_ROW) || [])[3]).filter(Boolean));
  const phaseOf = new Map(traceRows(lines).map((row) => [row.id, (row.cells[2] || '').trim()]));
  const mapped = [...ids].filter((id) => /^Phase\s+\d+/.test(phaseOf.get(id) || '')).length;
  const counts = {
    'v1 requirements': `${ids.size} total`,
    'Mapped to phases': `${mapped}`,
    Unmapped: `${ids.size - mapped} ${ids.size === mapped ? '✓' : '⚠️'}`,
  };
  const start = lines.indexOf('**Coverage:**');
  for (let i = start + 1; start >= 0 && i < lines.length; i += 1) {
    const label = (lines[i].match(/^- (v1 requirements|Mapped to phases|Unmapped):/) || [])[1];
    if (label) lines[i] = `- ${label}: ${counts[label]}`;
  }
}

// @invariant: an owned requirements file never loses a row, a heading, a checked box or a Complete status.
function projectRequirements(rows, fingerprint, coreValue, owned = null) {
  const lines = (owned ?? REQUIREMENTS_TEMPLATE).split(/\r?\n/);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const listed = new Set();
  lines[2] = marker(fingerprint);
  for (let i = 0; i < lines.length; i += 1) {
    const item = lines[i].match(REQUIREMENT_ROW);
    if (lines[i].startsWith('**Core Value:**')) lines[i] = `**Core Value:** ${coreValue}`;
    if (item) {
      listed.add(item[3]);
      const row = byId.get(item[3]);
      if (row) mergeRequirement(lines, i, item, row);
    }
  }
  if (!lines.includes('## Traceability')) lines.push('', '## Traceability', '', '| Requirement | Phase | Status |', '|---|---|---|');
  const traced = new Set();
  for (const { index, id, cells } of traceRows(lines)) {
    traced.add(id);
    const row = byId.get(id);
    if (row) lines[index] = mergeTraceRow(cells, row);
  }
  let anchor = lastInSection(lines, REQUIREMENTS_HEADING, REQUIREMENT_ROW);
  if (anchor < 0) anchor = lines.findLastIndex((line) => REQUIREMENT_ROW.test(line));
  if (anchor < 0) anchor = lines.indexOf('## v1 Requirements');
  insertAfter(lines, anchor, rows.filter((row) => !listed.has(row.id)).map((row) => requirementLine(row, row.status === 'Complete')));
  insertAfter(lines, lastInSection(lines, '## Traceability', /^\s*\|/),
    rows.filter((row) => !traced.has(row.id)).map((row) => traceLine(row, row.status)));
  updateCoverage(lines);
  return lines.join('\n');
}

function latestActivity(planRecords) {
  const dates = planRecords.map((plan) => plan.merged_at || plan.delivery.since)
    .map((value) => Date.parse(value || ''))
    .filter(Number.isFinite);
  return dates.length ? new Date(Math.max(...dates)).toISOString() : '2000-01-01T00:00:00.000Z';
}

function projectionBlockers(phases, planRecords, evidenceByPhase) {
  const derived = [];
  for (const plan of planRecords) {
    if (plan.delivery_status !== 'merged') {
      derived.push(`${plan.ticket}: delivery status is ${plan.delivery_status}`);
    }
  }
  for (const phase of phases) {
    const evidence = evidenceByPhase.get(phase.number);
    // Roadmap placeholders without delivery plans are not actionable
    // blockers. Once a phase has delivery evidence, every non-green state must
    // remain visible in STATE.md.
    if (evidence && evidence.plans.length && evidence.status !== 'passed') {
      derived.push(`Phase ${phase.number}: ${evidence.reason}`);
    }
  }
  return derived;
}

function renderState({ phases, planRecords, evidenceByPhase, fingerprint, coreValue, blockers, lastActivity, controller }) {
  const completedPlans = planRecords.filter((plan) => plan.delivery_status === 'merged').length;
  const completedPhases = [...evidenceByPhase.values()].filter((e) => e.status === 'passed').length;
  const totalPlans = planRecords.length;
  const percent = totalPlans ? Math.floor((completedPlans / totalPlans) * 100) : 0;
  const firstIncomplete = phases.findIndex((phase) => evidenceByPhase.get(phase.number).status !== 'passed');
  const currentIndex = firstIncomplete >= 0 ? firstIncomplete : phases.length - 1;
  const current = currentIndex >= 0 ? phases[currentIndex] : null;
  const currentEvidence = current ? evidenceByPhase.get(current.number) : null;
  const bar = `${'█'.repeat(Math.floor(percent / 10))}${'░'.repeat(10 - Math.floor(percent / 10))}`;
  const phaseRows = phases.map((phase) => {
    const evidence = evidenceByPhase.get(phase.number);
    return `| ${phase.number} | ${evidence.plans.length} | ${evidence.merged} | ${evidence.status} |`;
  });
  const allBlockers = [...new Set([
    ...blockers,
    ...projectionBlockers(phases, planRecords, evidenceByPhase),
  ])];
  const blockerLines = allBlockers.length ? allBlockers.slice(0, 8).map((item) => `- ${item}`) : ['- None.'];
  const controllerRows = controller.runs.length
    ? controller.runs.map((run) => `| ${run.run_id} | ${run.ticket || '—'} | ${run.runtime || '—'} | ${run.state || '—'} | ${run.wait_kind || '—'} | ${run.receipt.status} | ${run.usage.length ? run.usage.map((row) => row.usage_status).join(', ') : '—'} |`)
    : ['| — | — | — | no active controller runs observed | — | — | — |'];
  const controllerBlock = controller.runs.length || controller.observations.length
    ? [
      '## Controller Runtime',
      '',
      `Controller runs: ${controller.runs.length}`,
      '',
      '| Run | Ticket | Runtime | State | Technical wait | Receipt | Usage |',
      '|---|---|---|---|---|---|---|',
      ...controllerRows,
      ...(controller.observations.length ? ['', `Unbound observations: ${controller.observations.length}`] : []),
      '',
    ]
    : [];
  return [
    '---',
    `# ${marker(fingerprint).slice(5, -4)}`,
    "gsd_state_version: '1.0'",
    'status: planning',
    'progress:',
    `  total_phases: ${phases.length}`,
    `  completed_phases: ${completedPhases}`,
    `  total_plans: ${totalPlans}`,
    `  completed_plans: ${completedPlans}`,
    `  percent: ${percent}`,
    '---',
    '',
    '# Project State',
    '',
    '## Project Reference',
    '',
    'See: .planning/PROJECT.md (updated by Shipyard GSD synchronization)',
    '',
    `**Core value:** ${coreValue}`,
    `**Current focus:** ${current ? `Phase ${current.number}: ${current.title}` : 'No phase declared'}`,
    '',
    '## Current Position',
    '',
    `Phase: ${current ? `${currentIndex + 1} of ${phases.length} (Phase ${current.number}: ${current.title})` : 'None'}`,
    `Plan: ${currentEvidence ? `${currentEvidence.merged} of ${currentEvidence.plans.length} merged` : 'None'}`,
    `Status: ${currentEvidence ? currentEvidence.status : 'Planning'}`,
    `Last activity: ${dateOnly(lastActivity)} — Shipyard projection synchronized`,
    '',
    `Progress: [${bar}] ${percent}%`,
    '',
    ...controllerBlock,
    '## Performance Metrics',
    '',
    `- Total plans completed: ${completedPlans}`,
    '- Average duration: not measured by the projection',
    '- Total execution time: not measured by the projection',
    '',
    '**By Phase:**',
    '',
    '| Phase | Plans | Merged | Verification |',
    '|---|---:|---:|---|',
    ...phaseRows,
    '',
    '## Accumulated Context',
    '',
    '### Decisions',
    '',
    '- Shipyard delivery state is authoritative for execution; this file is a native GSD projection.',
    '- A merged ticket does not imply a verified phase.',
    '',
    '### Pending Todos',
    '',
    'Review and resolve phase integration findings shown in the phase artifacts.',
    '',
    '### Blockers/Concerns',
    '',
    ...blockerLines,
    '',
    '## Deferred Items',
    '',
    '| Category | Item | Status | Deferred At | Milestone |',
    '|---|---|---|---|---|',
    '| Evidence | Historical phases without integration proof | Visible, not fabricated | 2026-09-10 | ADR-013 |',
    '',
    '## Session Continuity',
    '',
    `Last session: ${isoDate(lastActivity).slice(0, 16).replace('T', ' ')}`,
    'Stopped at: Shipyard GSD projection synchronized from the delivery graph.',
    'Resume file: None',
    '',
  ].join('\n');
}

function renderSummary(plan, fingerprint) {
  const complete = plan.delivery_status === 'merged';
  const status = complete ? 'complete' : 'halted';
  const completionDate = complete ? dateOnly(plan.merged_at, null) : null;
  const provides = complete ? `Delivery evidence for ${plan.ticket}` : `Tracked delivery state for ${plan.ticket}`;
  return [
    '---',
    `# ${marker(fingerprint).slice(5, -4)}`,
    `phase: ${pad(plan.phase)}-${slugify(plan.dirName.replace(/^\d+-/, ''))}`,
    `plan: ${plan.plan}`,
    'subsystem: shipyard delivery',
    'tags: [shipyard, gsd, delivery-projection]',
    'provides:',
    `  - ${provides}`,
    'affects: [GSD progress, Shipyard delivery]',
    'actuals:',
    '  tokens: 0',
    '  tasks: 0',
    '  commits: 0',
    'tech-stack:',
    '  added: []',
    '  patterns: [evidence-based projection]',
    'key-files:',
    '  created: []',
    '  modified: []',
    'key-decisions:',
    '  - "Shipyard delivery state is projected; no native executor claim is invented."',
    'duration: 0min',
    ...(completionDate ? [`completed: ${completionDate}`] : []),
    `status: ${status}`,
    'shipyard_sync: delivery-projection',
    `shipyard_source_fingerprint: ${fingerprint}`,
    '---',
    '',
    `# Phase ${plan.phase}: ${plan.title} — Delivery Projection`,
    '',
    `**${complete ? 'Plan delivery is evidenced by a merged ticket.' : 'Plan delivery is not complete; the projection preserves the current state.'}**`,
    '',
    '## Delivery Evidence',
    '',
    `- Ticket: ${plan.ticket}`,
    `- Delivery status: ${plan.delivery_status}`,
    `- PR: ${plan.delivery.pr ? `#${plan.delivery.pr}` : 'not observed'}`,
    `- Source plan: ${plan.relativeFile}`,
    complete ? '- This summary is complete because the delivery state observes `merged`.' : '- This summary is halted until the delivery state observes `merged`.',
    '',
    '## Decisions & Deviations',
    '',
    'Generated by Shipyard; this is not a native GSD executor transcript.',
    '',
    '## Next Phase Readiness',
    '',
    complete ? 'The ticket-level delivery record is complete; phase verification remains represented by the phase UAT/VERIFICATION artifacts.' : 'Resume the delivery loop from the current ticket state.',
    '',
  ].join('\n');
}

function renderUat(phase, evidence, fingerprint) {
  const phaseStatus = evidence.status;
  const hasPlans = evidence.plans.length > 0;
  const planResult = hasPlans && evidence.allMerged ? 'passed' : 'pending';
  const integrationResult = evidence.integration.status === 'passed'
    ? 'passed'
    : evidence.integration.status === 'needs-fix' ? 'failed' : 'pending';
  const verificationResult = evidence.verification.status === 'passed'
    ? 'passed'
    : evidence.verification.status === 'failed' ? 'failed' : 'pending';
  return [
    '---',
    `# ${marker(fingerprint).slice(5, -4)}`,
    `phase: ${phase.number}`,
    `status: ${phaseStatus === 'passed' ? 'passed' : phaseStatus === 'gaps_found' ? 'failed' : 'pending'}`,
    `result: ${phaseStatus === 'passed' ? 'passed' : phaseStatus === 'gaps_found' ? 'failed' : 'pending'}`,
    'shipyard_sync: evidence-projection',
    `shipyard_source_fingerprint: ${fingerprint}`,
    '---',
    '',
    `# Phase ${phase.number}: ${phase.title} — UAT Projection`,
    '',
    'This file is generated from the delivery graph and phase integration evidence.',
    '',
    '### 1. Delivery plans are accounted for',
    `result: ${planResult}`,
    `expected: ${hasPlans ? `all ${evidence.plans.length} phase plan(s) are merged` : 'at least one delivery PLAN.md is present'}`,
    `actual: ${hasPlans ? `${evidence.merged} merged` : 'no delivery PLAN.md files; evidence is missing'}`,
    '',
    '### 2. Integration evidence is explicit',
    `result: ${integrationResult}`,
    `expected: an explicit passed verdict in ${path.posix.join('.planning', 'phases', phase.dirName, 'INTEGRATION.md')}`,
    `actual: ${evidence.integration.status} — ${evidence.integration.reason}`,
    '',
    '### 3. Phase verification is evidence-backed',
    `result: ${verificationResult}`,
    'expected: positive repository-local verification evidence is present',
    `actual: ${evidence.verification.status} — ${evidence.verification.reason}`,
    '',
  ].join('\n');
}

function renderVerification(phase, evidence, fingerprint) {
  const status = evidence.status === 'passed' ? 'passed' : evidence.status === 'gaps_found' ? 'gaps_found' : 'human_needed';
  const rows = evidence.plans.length
    ? evidence.plans.map((plan) => `| ${plan.ticket} | ${plan.delivery_status} | ${plan.delivery_status === 'merged' ? '✓ VERIFIED' : plan.delivery_status === 'unknown' ? '✗ FAILED' : '? UNCERTAIN'} |`).join('\n')
    : '| — | no plans | ? UNCERTAIN |';
  const planEvidence = evidence.plans.length
    ? `${evidence.merged}/${evidence.plans.length} delivery records are merged`
    : 'No PLAN files are present; delivery evidence is missing';
  const planStatus = evidence.plans.length
    ? (evidence.allMerged ? '✓ VERIFIED' : evidence.plans.some((plan) => plan.delivery_status === 'unknown') ? '✗ FAILED' : '? UNCERTAIN')
    : '? UNCERTAIN';
  return [
    '---',
    `# ${marker(fingerprint).slice(5, -4)}`,
    `phase: ${phase.number}`,
    `status: ${status}`,
    `shipyard_source_fingerprint: ${fingerprint}`,
    '---',
    '',
    `# Phase ${phase.number}: ${phase.title} — Verification Projection`,
    '',
    `**Status:** ${status}`,
    '',
    '## Observable Truths',
    '',
    '| Truth | Evidence | Status |',
    '|---|---|---|',
    `| Every phase plan is accounted for | ${planEvidence} | ${planStatus} |`,
    `| Integration is coherent | ${evidence.integration.reason} | ${evidence.integration.status === 'passed' ? '✓ VERIFIED' : evidence.integration.status === 'needs-fix' ? '✗ FAILED' : '? UNCERTAIN'} |`,
    `| Verification evidence is present | ${evidence.verification.reason} | ${evidence.verification.status === 'passed' ? '✓ VERIFIED' : evidence.verification.status === 'failed' ? '✗ FAILED' : '? UNCERTAIN'} |`,
    '',
    '## Plan Evidence',
    '',
    '| Ticket | Delivery | Plan status |',
    '|---|---|---|',
    rows,
    '',
    '## Verification Commands',
    '',
    '- `gsd-tools phase uat-passed ' + phase.number + ' --raw`',
    '',
    '## Gaps Summary',
    '',
    evidence.status === 'passed' ? '**No gaps found in the available repository evidence.**' : `**Not green:** ${evidence.reason}.`,
    '',
  ].join('\n');
}

function renderRoadmapBlock({ phases, evidenceByPhase, planRecords, fingerprint }) {
  const completedPlans = planRecords.filter((plan) => plan.delivery_status === 'merged').length;
  const completePhases = phases.filter((phase) => evidenceByPhase.get(phase.number).status === 'passed').length;
  const lines = [
    ROADMAP_BEGIN,
    '## Shipyard synchronization (generated)',
    '',
    `- Source fingerprint: \`${fingerprint}\``,
    `- Plans merged: ${completedPlans}/${planRecords.length}`,
    `- Phases verified: ${completePhases}/${phases.length}`,
    `- Current phase: ${phases.find((phase) => evidenceByPhase.get(phase.number).status !== 'passed')?.number || 'none'}`,
    '',
    '| Phase | Plans | Merged | Verification |',
    '|---|---:|---:|---|',
    ...phases.map((phase) => {
      const evidence = evidenceByPhase.get(phase.number);
      return `| ${phase.number} — ${phase.title} | ${evidence.plans.length} | ${evidence.merged} | ${evidence.status} |`;
    }),
    '',
    ROADMAP_END,
  ];
  return lines.join('\n');
}

function replaceRoadmapBlock(original, block) {
  const hasBegin = original.includes(ROADMAP_BEGIN);
  const hasEnd = original.includes(ROADMAP_END);
  if (hasBegin !== hasEnd) throw new Error('ROADMAP.md has an incomplete Shipyard synchronization block');
  if (!hasBegin) return `${String(original).trimEnd()}\n\n${block}\n`;
  return String(original).replace(
    new RegExp(`${escapeRegExp(ROADMAP_BEGIN)}[\\s\\S]*?${escapeRegExp(ROADMAP_END)}`),
    block,
  );
}

function generatedFileContent({ root, roadmap }, file, expected, { adoptNative = false } = {}) {
  const existing = readText(root, file);
  // ROADMAP is human-authored outside its marked block; all other projection
  // files are wholly owned and must carry our marker before they are replaced.
  // Adoption is an explicit direct-sync action. Lifecycle gates never pass the
  // flag, so an unmarked native file remains a hard error there.
  const adopted = existing != null && file !== roadmap && !hasMarker(existing, file);
  if (adopted && !adoptNative) {
    throw new Error(`${posixRelative(root, file)} exists but is not owned by ${FILE_MARKER}`);
  }
  return { file, existing, expected, adopted };
}

function leasedPhaseDirs({ root, phases }, dirNames) {
  const { activePhaseLease, sharedPlanningWriterRoot } = require('./planning-writer-lease.cjs');
  const stateRoot = sharedPlanningWriterRoot();
  return new Set(dirNames.filter((dirName) =>
    activePhaseLease({ worktree: root, phaseDir: path.join(phases, dirName), stateRoot })));
}

function findObsoleteGeneratedFiles({ root, phases }, expected, { prune = true, leased = new Set() } = {}) {
  if (!prune) return [];
  const expectedSet = new Set(expected.map((file) => path.resolve(file)));
  const obsolete = [];
  const candidates = [];
  if (fs.existsSync(phases)) {
    for (const dirName of listPhaseDirs(phases)) {
      if (leased.has(dirName)) continue;
      const dir = path.join(phases, dirName);
      for (const name of fs.readdirSync(dir)) {
        if (!/-SUMMARY\.md$|-UAT\.md$|-VERIFICATION\.md$/.test(name)) continue;
        candidates.push(path.join(dir, name));
      }
    }
  }
  for (const file of candidates) {
    if (!expectedSet.has(path.resolve(file)) && hasMarker(readText(root, file) || '', file)) obsolete.push(file);
  }
  return obsolete;
}

function phaseMembers(phase, planRecords) {
  return planRecords
    .filter((plan) => plan.phase === phase.number)
    .map((plan) => ({ ticket: plan.ticket, status: plan.delivery_status }))
    .sort((a, b) => a.ticket.localeCompare(b.ticket));
}

function phaseEvidenceSnapshot(phase, evidence) {
  return {
    number: phase.number,
    title: phase.title,
    dirName: phase.dirName,
    status: evidence.status,
    reason: evidence.reason,
    merged: evidence.merged,
    planCount: evidence.plans.length,
  };
}

function ticketFingerprint(plan, state) {
  return sourceFingerprint([
    [plan.relativeFile, normalizeForHash(plan.raw)],
    ['delivery-facts', JSON.stringify(stablePlanFacts(state, plan))],
  ]);
}

function phaseFingerprint(phase, planRecords, evidence) {
  return sourceFingerprint([
    ['declaration', JSON.stringify({ number: phase.number, title: phase.title, dirName: phase.dirName })],
    ['members', JSON.stringify(phaseMembers(phase, planRecords))],
    ['integration', JSON.stringify({
      status: evidence.integration.status,
      reason: evidence.integration.reason,
      verification_status: evidence.verification.status,
      verification_reason: evidence.verification.reason,
    })],
  ]);
}

function stateFingerprint({ phases, planRecords, evidenceByPhase, state, coreValue, blockers, lastActivity, controller }) {
  const phaseViews = phases.map((phase) => phaseEvidenceSnapshot(phase, evidenceByPhase.get(phase.number)));
  const entries = [
    ['phases', JSON.stringify(phaseViews)],
    ['plans', deliveryStateProjection(state, planRecords)],
    ['core-value', coreValue],
    ['blockers', JSON.stringify(blockers)],
    ['activity', lastActivity],
  ];
  if (controller.runs.length || controller.observations.length) entries.push(['controller', JSON.stringify(controller)]);
  return sourceFingerprint(entries);
}

function requirementsFingerprint({ roadmapInfo, phases, evidenceByPhase, coreValue }) {
  const phaseForRequirement = requirementsPhaseMap(roadmapInfo, phases);
  const mapping = [...phaseForRequirement.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const statuses = phases
    .map((phase) => ({ number: phase.number, status: evidenceByPhase.get(phase.number).status }))
    .sort((a, b) => a.number - b.number);
  return sourceFingerprint([
    ['requirements', JSON.stringify(roadmapInfo.requirements)],
    ['mapping', JSON.stringify(mapping)],
    ['core-value', coreValue],
    ['phase-status', JSON.stringify(statuses)],
  ]);
}

function roadmapBlockFingerprint({ roadmapInfo, phases, evidenceByPhase, planRecords }) {
  const phaseViews = phases.map((phase) => {
    const snapshot = phaseEvidenceSnapshot(phase, evidenceByPhase.get(phase.number));
    return { number: snapshot.number, title: snapshot.title, merged: snapshot.merged, planCount: snapshot.planCount, status: snapshot.status };
  });
  const totals = {
    merged: planRecords.filter((plan) => plan.delivery_status === 'merged').length,
    total: planRecords.length,
  };
  return sourceFingerprint([
    ['roadmap', `${normalizeForHash(roadmapInfo.clean).trimEnd()}\n`],
    ['phases', JSON.stringify(phaseViews)],
    ['totals', JSON.stringify(totals)],
  ]);
}

function buildSnapshot({ phase: focusPhase = null, adoptNative = false, includeLeased = false,
  project = projectPaths(resolveSyncGraph([]).dir), deadline = Infinity, metrics } = {}) {
  if (Date.now() >= deadline) throw deadlineError('GSD build');
  if (metrics) metrics.gsd_builds += 1;
  const { root, planning, phases, roadmap, graphDir: GRAPH_DIR } = project;
  const RUN_STORE = path.join(GRAPH_DIR, 'runs', 'runs.json');
  const roadmapText = readText(root, roadmap);
  const projectText = readText(root, path.join(planning, 'PROJECT.md'));
  const graph = readJson(root, path.join(GRAPH_DIR, 'tickets.json'));
  const state = readJson(root, path.join(GRAPH_DIR, 'delivery-state.json'));
  const front = readJson(root, path.join(GRAPH_DIR, 'delivery-front.json'));
  const runStore = readJson(root, RUN_STORE);
  const usageRows = readUsageRows(root, path.join(GRAPH_DIR, 'usage-attribution.jsonl'), metrics);
  const controller = controllerStateProjection(runStore, usageRows);
  const roadmapInfo = parseRoadmap(roadmapText || '');
  const existingDirs = listPhaseDirs(phases);
  const phaseList = phaseNameMap(roadmapInfo, existingDirs);
  const collected = collectPlans(project, existingDirs, deadline, metrics);
  if (collected.deliveryPlanFileCount === 0) {
    return {
      applicable: false,
      ok: true,
      blockers: [],
      warnings: [],
      source_fingerprint: null,
      generated: [],
      obsolete: [],
      phases: [],
      counts: { phases: 0, plans: 0, merged_plans: 0, verified_phases: 0, generated_files: 0, obsolete_files: 0 },
    };
  }
  const sourceCheck = checkSource({ roadmapText, roadmapInfo, projectText, plans: collected.plans, planErrors: collected.errors, graph, state, front });
  const { blockers, warnings } = sourceCheck;
  if (focusPhase != null && !phaseList.some((phase) => phase.number === Number(focusPhase))) {
    blockers.push(`requested phase ${focusPhase} is not declared in ROADMAP.md`);
  }
  const observed = effectiveObservations(root, collected.plans, state || {});
  const planRecords = makePlanRecords(collected.plans, observed.state);
  const evidenceByPhase = new Map();
  for (const phase of phaseList) {
    const integration = integrationStatus(readText(root, path.join(phases, phase.dirName, 'INTEGRATION.md')));
    evidenceByPhase.set(phase.number, phaseEvidence(phase, planRecords, integration));
  }
  // delivery-front.json is a live dispatch cache. It carries generated_at,
  // observed_at, generation, and dispatch timestamps that change on ordinary
  // state-sync heartbeats, while none of those fields feed this projection.
  const coreValue = parseProjectCore(projectText);
  const lastActivity = latestActivity(planRecords);
  const ticketFingerprints = new Map(planRecords.map((plan) => [plan.ticket, ticketFingerprint(plan, observed.state)]));
  const phaseFingerprints = new Map(phaseList.map((phase) =>
    [phase.number, phaseFingerprint(phase, planRecords, evidenceByPhase.get(phase.number))]));
  const stateFp = stateFingerprint({ phases: phaseList, planRecords, evidenceByPhase, state: observed.state, coreValue, blockers, lastActivity, controller });
  const requirementsFp = requirementsFingerprint({ roadmapInfo, phases: phaseList, evidenceByPhase, coreValue });
  const roadmapBlockFp = roadmapBlockFingerprint({ roadmapInfo, phases: phaseList, evidenceByPhase, planRecords });
  // @invariant: fingerprint is reported as source_fingerprint; each file above embeds its own fp instead.
  const fingerprint = sourceFingerprint([
    ...[...ticketFingerprints.entries()].map(([ticket, fp]) => [`ticket:${ticket}`, fp]),
    ...[...phaseFingerprints.entries()].map(([number, fp]) => [`phase:${number}`, fp]),
    ['state', stateFp],
    ['requirements', requirementsFp],
    ['roadmap', roadmapBlockFp],
  ].sort((a, b) => a[0].localeCompare(b[0])));
  // @invariant: no phase file is written while a planning writer holds that phase; it is projected on a later run.
  const leased = includeLeased ? new Set() : leasedPhaseDirs(project, existingDirs);
  for (const dirName of [...leased].sort()) warnings.push(`phase ${dirName} projection deferred: a planning writer holds that phase`);
  const expected = new Map();
  expected.set(path.join(planning, 'STATE.md'), renderState({ phases: phaseList, planRecords, evidenceByPhase, fingerprint: stateFp, coreValue, blockers, lastActivity, controller }));
  const requirementsFile = path.join(planning, 'REQUIREMENTS.md');
  const requirementsText = readText(root, requirementsFile);
  expected.set(requirementsFile, projectRequirements(requirementRows(roadmapInfo, phaseList, evidenceByPhase), requirementsFp, coreValue,
    requirementsText != null && hasMarker(requirementsText, requirementsFile) ? requirementsText : null));
  expected.set(roadmap, replaceRoadmapBlock(roadmapText || '', renderRoadmapBlock({ phases: phaseList, evidenceByPhase, planRecords, fingerprint: roadmapBlockFp })));
  for (const plan of planRecords.filter((record) => (focusPhase == null || record.phase === Number(focusPhase))
    && !leased.has(path.basename(path.dirname(record.file))))) {
    expected.set(summaryPath(plan), observed.keptSummaries.get(plan.ticket) ?? renderSummary(plan, ticketFingerprints.get(plan.ticket)));
  }
  for (const phase of phaseList) {
    if (focusPhase != null && phase.number !== Number(focusPhase)) continue;
    if (leased.has(phase.dirName)) continue;
    const evidence = evidenceByPhase.get(phase.number);
    const dir = path.join(phases, phase.dirName);
    const phaseFp = phaseFingerprints.get(phase.number);
    expected.set(path.join(dir, `${phase.dirName}-UAT.md`), renderUat(phase, evidence, phaseFp));
    expected.set(path.join(dir, `${phase.dirName}-VERIFICATION.md`), renderVerification(phase, evidence, phaseFp));
  }
  const generated = [...expected.entries()].map(([file, content]) => generatedFileContent(project, file, content, { adoptNative }));
  const obsolete = findObsoleteGeneratedFiles(project, [...expected.keys()], { prune: focusPhase == null, leased });
  const counts = {
    phases: phaseList.length,
    plans: planRecords.length,
    merged_plans: planRecords.filter((plan) => plan.delivery_status === 'merged').length,
    verified_phases: [...evidenceByPhase.values()].filter((evidence) => evidence.status === 'passed').length,
    generated_files: generated.length,
    obsolete_files: obsolete.length,
  };
  return {
    applicable: true,
    ok: blockers.length === 0,
    blockers,
    warnings,
    source_fingerprint: fingerprint,
    root,
    generated,
    obsolete,
    phases: phaseList.map((phase) => ({
      phase: phase.number,
      title: phase.title,
      directory: phase.dirName,
      status: evidenceByPhase.get(phase.number).status,
      reason: evidenceByPhase.get(phase.number).reason,
    })),
    counts,
    controller,
  };
}

// @contract: lists marker-owned STATE, UAT and VERIFICATION files that hold exactly what this projection writes.
function intactGeneratedFiles(graphDir) {
  // @invariant: read-only, so held phases are compared too; the marker filter drops unowned files.
  const snapshot = buildSnapshot({ project: projectPaths(graphDir), adoptNative: true, includeLeased: true });
  if (!snapshot.ok) return new Set();
  return new Set(snapshot.generated
    .filter((item) => /(?:[\\/]STATE|-UAT|-VERIFICATION)\.md$/.test(item.file)
      && item.existing === item.expected && hasMarker(item.existing, item.file))
    .map((item) => item.file));
}

function isSame(root, file, expected) {
  return readText(root, file) === expected;
}

function checkSnapshot(snapshot) {
  const { root } = snapshot;
  const drift = [];
  for (const item of snapshot.generated) {
    if (!isSame(root, item.file, item.expected)) drift.push(`${posixRelative(root, item.file)} is missing or stale`);
  }
  for (const file of snapshot.obsolete) drift.push(`${posixRelative(root, file)} is obsolete generated output`);
  return drift;
}

function publishSnapshot(snapshot, deadline) {
  const { root } = snapshot;
  if (snapshot.blockers.length) throw new Error(snapshot.blockers.join('; '));
  for (const item of snapshot.generated) {
    if (Date.now() >= deadline) throw deadlineError('GSD projection writes');
    // state-sync now calls this writer after every delivery round. Avoid
    // replacing identical files so a quiet heartbeat remains a no-op on disk.
    if (isSame(root, item.file, item.expected)) continue;
    fs.mkdirSync(path.dirname(item.file), { recursive: true });
    writeAtomic(item.file, item.expected);
  }
  for (const file of snapshot.obsolete) {
    if (Date.now() >= deadline) throw deadlineError('GSD projection cleanup');
    // Only delete files that were positively identified as ours in the snapshot.
    // No glob or recursive deletion is used here.
    if (hasMarker(readText(root, file) || '', file)) fs.unlinkSync(file);
  }
}

function resultFor(snapshot, args, drift = []) {
  const { root } = snapshot;
  return {
    ok: snapshot.blockers.length === 0 && drift.length === 0,
    mode: args.check ? 'check' : 'write',
    applicable: snapshot.applicable,
    phase: args.phase,
    source_fingerprint: snapshot.source_fingerprint,
    generated_files: snapshot.generated.map((item) => posixRelative(root, item.file)),
    adopted_files: args.check ? [] : snapshot.generated.filter((item) => item.adopted).map((item) => posixRelative(root, item.file)),
    obsolete_files: snapshot.obsolete.map((file) => posixRelative(root, file)),
    phases: snapshot.phases,
    counts: snapshot.counts,
    warnings: snapshot.warnings || [],
    blockers: [...snapshot.blockers, ...drift],
  };
}

function help() {
  return [
    'usage: gsd-sync.cjs [--graph <directory>] [--check] [--json] [--adopt-native] [--phase <number>]',
    '',
    'Project Shipyard delivery evidence into native GSD artifacts.',
    'The command is local-only and inert only when no Shipyard delivery plans exist.',
    '--adopt-native is an explicit ownership transfer for existing native GSD projection files; lifecycle gates never pass it.',
    '--phase performs a targeted projection of one phase while keeping global state coherent; run a full sync before ship.',
  ].join('\n');
}

function run(args, { deadline = Infinity, metrics } = {}) {
  const project = projectPaths(resolveSyncGraph(args.graph === null || args.graph === undefined ? [] : ['--graph', args.graph]).dir);
  if (args.help) return { help: help(), code: 0 };
  const ROOT = project.root;
  const build = () => buildSnapshot({ project, phase: args.phase, adoptNative: args.adoptNative, deadline, metrics });
  if (!Number.isFinite(deadline) || args.check) {
    const snapshot = build();
    if (!snapshot.applicable) return { result: { ok: true, applicable: false }, code: 0 };
    if (args.check) {
      const drift = checkSnapshot(snapshot);
      return { result: resultFor(snapshot, args, drift), code: snapshot.blockers.length || drift.length ? 1 : 0 };
    }
  }
  // Share the state lock with state-sync and dispatch-record's front refresh.
  // The projection reads delivery-state/front while publishing generated
  // artifacts; a private lock would let a board update land between those
  // reads and produce a native projection for a different observation.
  const buildAndPublish = () => {
    const lockedAt = process.hrtime.bigint();
    try {
      const locked = build();
      if (locked.applicable) publishSnapshot(locked, deadline);
      return locked;
    } finally {
      if (metrics) metrics.gsd_state_lock_ms += Number(process.hrtime.bigint() - lockedAt) / 1e6;
    }
  };
  const options = { label: 'gsd-sync' };
  const published = Number.isFinite(deadline)
    ? withDeadlineLock(lockDirFor(ROOT), 'state', deadline, buildAndPublish, options)
    : withLock(lockDirFor(ROOT), 'state', buildAndPublish, options);
  if (Date.now() >= deadline) throw deadlineError('GSD finalization');
  if (!published.applicable) return { result: { ok: true, applicable: false }, code: 0 };
  return { result: resultFor(published, args), code: published.blockers.length ? 1 : 0 };
}

function main(argv = process.argv.slice(2)) {
  let args;
  const inherited = Number(process.env.SHIPYARD_STATE_SYNC_DEADLINE_MS);
  const deadline = Number.isFinite(inherited) ? inherited - 150 : Infinity;
  const metrics = Number.isFinite(deadline) ? {
    gsd_builds: 0, plan_scans: 0, plan_rows: 0, gsd_usage_rows: 0, gsd_usage_bytes: 0, gsd_state_lock_ms: 0,
  } : undefined;
  try {
    args = parseArgs(argv);
    const output = run(args, { deadline, metrics });
    if (output.help) console.log(output.help);
    else if (args.json) console.log(JSON.stringify({ ...output.result, metrics }));
    else if (output.result && output.result.applicable === false) console.log('gsd-sync: not applicable — no Shipyard delivery plans');
    else if (output.result && output.result.ok) {
      for (const warning of output.result.warnings || []) console.error(`gsd-sync: warning: ${warning}`);
      if (args.adoptNative && !args.check) {
        const adopted = output.result.adopted_files || [];
        console.log(`gsd-sync: native adoption — ${adopted.length ? adopted.join(', ') : 'none'}`);
      }
      console.log(`gsd-sync: ${args.check ? 'projection is synchronized' : 'projection published'} (${output.result.counts.generated_files} generated files)`);
    }
    else console.error(`gsd-sync: blocked — ${(output.result.blockers || []).join('; ')}`);
    return output.code;
  } catch (error) {
    const code = error instanceof CliError ? 2 : 1;
    if (args && args.json) console.log(JSON.stringify({ ok: false, error: error.message, metrics,
      ...(error.code === 'ETIMEDOUT' ? { timed_out: true } : {}) }));
    else console.error(`gsd-sync: ${error.message}`);
    return code;
  }
}

module.exports = {
  parseArgs,
  resolveSyncGraph,
  parseRoadmap,
  parsePhaseRequirements,
  integrationStatus,
  verificationEvidence,
  canonicalTicket,
  deliveryStateProjection,
  controllerStateProjection,
  sourceFingerprint,
  buildSnapshot,
  checkSnapshot,
  intactGeneratedFiles,
  phaseHasRecordedMerge,
  run,
  marker,
  FILE_MARKER,
  ROADMAP_BEGIN,
  ROADMAP_END,
};

if (require.main === module) process.exitCode = main();
