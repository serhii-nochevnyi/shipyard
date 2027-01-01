#!/usr/bin/env node
'use strict';

// Gate 2 validator + generator of the ticket graph view.
//
// Scans .planning/phases/*/*-PLAN.md, reads plan frontmatter (GSD fields:
// phase, plan, type, wave, depends_on, files_modified, requirements + our
// `delivery:` block), validates the DAG and emits:
//   .planning/graph/tickets.json  (machine view, consumed by state-sync/deliver)
//   .planning/graph/tickets.yaml  (human view; generated -- do not edit)
//
// Checks: unique ticket ids, non-empty files_modified (the parallel-safety
// contract) and non-empty requirements, resolvable deps, no cycles, no
// files_modified overlap between dependency-unordered tickets, high risk =>
// human_checkpoint, and a well-formed `delivery.preauthorized` that only ever
// authorizes a stop the same ticket declares. Exits non-zero with an explicit
// error list when invalid.
//
// A ticket may target ANOTHER repository (`delivery.repo: owner/name`) — a phase
// that spans a backend and a frontend repo is normal. The repo is part of the
// graph's semantics, not decoration: branches do not exist across repos, so a
// dependency that crosses one cannot cascade (it has to MERGE first), and two
// tickets in different repos never "overlap" on an identical path.
//
// Every problem is COLLECTED and reported together: a malformed plan must not
// hide the other nine. The frontmatter parser lives in ./frontmatter.cjs.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseFrontmatter, planAcceptanceCriteria, planUnlistedCriteriaText } = require(path.join(__dirname, 'frontmatter.cjs'));
const { CRITERIA_MAX } = require(path.join(__dirname, 'code-review-core.cjs'));
const { phaseHasRecordedMerge, parseRoadmap, parsePhaseRequirements } = require(path.join(__dirname, 'gsd-sync.cjs'));
// The ONE ownership matcher. Gate 2's overlap check, the scope gate and
// base-merge all ask it, so a declaration that passes here is one all three can
// answer exactly — see path-owner.cjs for what the old prefix stump got wrong.
const { parse: parseDecl, mayIntersect, literalPrefix, GRAMMAR } = require(path.join(__dirname, 'path-owner.cjs'));
const { applies, conventionalType, CONVENTIONAL_TYPES, subjectViolations } = require(path.join(__dirname, 'pr-hygiene.cjs'));
const { inspectPlan, phaseDelivered } = require(path.join(__dirname, 'host-verification.cjs'));
const { deliverPlan } = require('./plan-delivery.cjs');
const { loadConfig, repoValue, epicJiraFor, EPIC_JIRA_KEY_RE } = require(path.join(__dirname, 'pipeline-config.cjs'));
const { normalizeTicketId, samePhase, projectPhaseDependencies, readIndependentEpics } = require('./phase-dependencies.cjs');

const ROOT = process.cwd();
const PHASES_DIR = path.join(ROOT, '.planning', 'phases');
const GRAPH_DIR = path.join(ROOT, '.planning', 'graph');

function fail(msg) {
  console.error(`validate-graph: ${msg}`);
  process.exit(1);
}

// Branch naming: ticket/<ID>-<slug(title)>. The slug is the ticket title with
// all punctuation/symbols stripped: lowercase, Cyrillic transliterated,
// every run of non-[a-z0-9] collapsed to a single "-", trimmed, max 40 chars.
const TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ie', ж: 'zh',
  з: 'z', и: 'y', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n',
  о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ь: '', ю: 'iu', я: 'ia', ы: 'y', э: 'e',
  ё: 'e', ъ: '',
};
function slugify(title, max = 40) {
  const lat = String(title).toLowerCase().split('')
    .map((c) => (c in TRANSLIT ? TRANSLIT[c] : c)).join('');
  return lat
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}
// @security: reads the manifest at origin/HEAD, so a branch cannot grant its own hygiene exemption.
function committedBaseRef(root) {
  try {
    const ref = execFileSync(
      'git', ['-C', root, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    return ref || null;
  } catch {
    return null;
  }
}
const hygiene = applies({ root: ROOT, ref: committedBaseRef(ROOT) || undefined });

let deliveryStateRead = false;
const deliveryStateRows = (() => {
  try {
    const raw = fs.readFileSync(path.join(GRAPH_DIR, 'delivery-state.json'), 'utf8');
    const parsed = JSON.parse(raw);
    deliveryStateRead = Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
    return (parsed && parsed.tickets) ? parsed.tickets : (parsed || {});
  } catch {
    return {};
  }
})();

// @contract: pr_branch is set only for a marker-matched PR whose head differs from the computed branch.
function recordedLegacyBranch(id) {
  const row = deliveryStateRows[id];
  const head = row && typeof row.pr_branch === 'string' ? row.pr_branch : null;
  return head && head.startsWith('ticket/') ? head : null;
}

const HYGIENE_SLUG_SRC = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HYGIENE_JIRA_SRC = '[A-Z][A-Z]+-\\d+';
const HYGIENE_BRANCH_RE = new RegExp(`^(?:${CONVENTIONAL_TYPES.join('|')})/(?:${HYGIENE_JIRA_SRC}-)?${HYGIENE_SLUG_SRC}$`);
function legacyBranchOk(id, branch) {
  return branch === `ticket/${id}` || branch.startsWith(`ticket/${id}-`);
}

function computedBranch(id, title, type, jira) {
  const slug = slugify(title);
  if (!hygiene) return slug ? `ticket/${id}-${slug}` : `ticket/${id}`;
  const prefix = jira ? `${jira}-` : '';
  const kind = conventionalType(type);
  return slug ? `${kind}/${prefix}${slug}` : `${kind}/${prefix}${id}`;
}
const BRANCH_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._/-]*[a-zA-Z0-9])?$/;
const safeBranch = (name) => typeof name === 'string' && BRANCH_RE.test(name) && !name.includes('..');

const warnings = [];
let previousViewUnreadable = false;
const previousView = (() => {
  const file = path.join(GRAPH_DIR, 'tickets.json');
  try {
    const view = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (view && typeof view === 'object') return view;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
  }
  previousViewUnreadable = true;
  warnings.push(`previous view ${path.relative(ROOT, file)} cannot be read, so every branch name is computed again — restore it from git if names were already recorded`);
  return {};
})();

const typedPrefix = (integration) => new RegExp(`^(?:${[integration, ...CONVENTIONAL_TYPES].join('|')})/`);
const RECORDED_FORMS = { tickets: typedPrefix('ticket'), epics: typedPrefix('epic') };

// @security: a recorded name becomes a git ref, so only a safe name in a Shipyard branch form is kept.
function recordedName(section, key, label) {
  const rows = previousView[section];
  const name = rows && Object.hasOwn(rows, key) ? rows[key]?.branch : null;
  if (name === null || name === undefined) return null;
  if (safeBranch(name) && RECORDED_FORMS[section].test(name)) return name;
  warnings.push(`${label}: recorded branch ${JSON.stringify(name)} is unsafe or not a Shipyard branch name, so it is ignored and the name is computed`);
  return null;
}

const KEYED_NAME_RE = new RegExp(`^((?:${CONVENTIONAL_TYPES.join('|')})/)(?:[A-Z][A-Z0-9]+-\\d+-)?([^/]+)$`);

function checkoutOf(repo) {
  const { repositorySlug } = require('./comment-policy.cjs');
  if (!repo || repo.toLowerCase() === repositorySlug(ROOT)?.toLowerCase()) return ROOT;
  const config = loadConfig(ROOT);
  const target = config.valid && config.config.repos[repo];
  return target && repositorySlug(target)?.toLowerCase() === repo.toLowerCase() ? target : null;
}

// @contract: a checkout that cannot be read counts as holding the branch, so its name is not changed.
function refExists(repo, name) {
  const root = checkoutOf(repo);
  if (!root) return true;
  try {
    return execFileSync('git', ['-C', root, 'for-each-ref', `refs/heads/${name}`, `refs/remotes/origin/${name}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '';
  } catch {
    return true;
  }
}

function started(id) {
  const row = deliveryStateRows[id] || {};
  return Boolean(row.pr || row.pr_branch || row.recorded_pr || row.unverified_pr)
    || ['branched', 'pr-open', 'merged'].includes(row.status);
}

function withCurrentKey(name, jira, ids, repos) {
  const parts = name && jira && EPIC_JIRA_KEY_RE.test(jira) ? KEYED_NAME_RE.exec(name) : null;
  if (!parts) return name;
  const renamed = `${parts[1]}${jira}-${parts[2]}`;
  if (renamed === name || ids.some(started) || repos.some((repo) => refExists(repo, name))) return name;
  return renamed;
}
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// A path that leaves the repo root can never be delivered: the executor works in
// a `git worktree` whose parent directory is the worktree ROOT, so
// `../other-repo/x.ts` resolves to nothing there — which is how tickets aimed at
// a sibling checkout became permanent no-ops (the run kept them "ready", the
// executor found nothing, the front never emptied honestly).
// This is a WARNING plus a flag, not a Gate 2 error: an unreachable path breaks
// ONE ticket, and failing the gate would stop delivery for every valid ticket in
// the graph. state-sync parks the flagged ticket with this reason instead.
function escapesRepo(f) {
  const s = String(f);
  return s.startsWith('/') || s === '..' || s.startsWith('../') || s.split('/').includes('..');
}

// --- collect plans ---
if (!fs.existsSync(PHASES_DIR)) fail(`missing ${path.relative(ROOT, PHASES_DIR)} — run decomposition first`);

const planFiles = [];
for (const phaseDir of fs.readdirSync(PHASES_DIR).sort()) {
  const dir = path.join(PHASES_DIR, phaseDir);
  let stat;
  try { stat = fs.statSync(dir); } catch { continue; } // dangling symlink / vanished entry
  if (!stat.isDirectory()) continue;
  for (const f of fs.readdirSync(dir).sort()) {
    if (/-PLAN\.md$/.test(f)) planFiles.push(path.join(dir, f));
  }
}
if (planFiles.length === 0) fail('no *-PLAN.md files under .planning/phases/');

let tickets = {};
const planTexts = new Map();
const planRequirements = new Map();
const errors = [];

for (const file of planFiles.sort()) {
  const rel = path.relative(ROOT, file);
  let deliveryInput;
  try { deliveryInput = deliverPlan({ graphDir: GRAPH_DIR, row: { plan: rel } }); }
  catch (error) {
    errors.push(`${rel}: ${error.code}: ${error.message}; prepare a concise self-contained PLAN within 65536 UTF-8 bytes before admission`);
    continue;
  }
  const { data: fm, errors: fmErrors } = parseFrontmatter(deliveryInput.plan.content);
  for (const e of fmErrors) errors.push(`${rel}:${e.line}: ${e.message}`);
  if (!fm) { errors.push(`${rel}: missing frontmatter`); continue; }
  const delivery = fm.delivery && typeof fm.delivery === 'object' && !Array.isArray(fm.delivery) ? fm.delivery : {};
  if (fm.delivery != null && !Object.keys(delivery).length) {
    errors.push(`${rel}: delivery: is present but not a mapping — expected the ticket/risk/human_checkpoint block`);
  }
  const base = path.basename(file).replace(/-PLAN\.md$/, ''); // e.g. "01-02"
  const [fPhase] = base.split('-');
  const id = normalizeTicketId(delivery.ticket, fm.phase ?? fPhase) || normalizeTicketId(base, fPhase);
  if (tickets[id]) { errors.push(`${rel}: duplicate ticket id ${id} (also in ${tickets[id].file})`); continue; }

  planTexts.set(id, deliveryInput.plan.content);
  planRequirements.set(id, (Array.isArray(fm.requirements) ? fm.requirements : []).map((r) => String(r).trim()).filter(Boolean));
  const title = typeof fm.title === 'string' && fm.title.trim() ? fm.title.trim() : base;
  const ticketType = fm.type ?? 'implementation';
  const jira = delivery.jira != null ? String(delivery.jira) : null;
  const repo = delivery.repo != null && String(delivery.repo).trim() ? String(delivery.repo).trim() : null;
  tickets[id] = {
    id,
    file: rel,
    title,
    phase: String(fm.phase ?? fPhase),
    phaseDir: path.basename(path.dirname(rel)),
    type: ticketType,
    declared_depends_on: Array.isArray(fm.depends_on) ? fm.depends_on : [],
    files: Array.isArray(fm.files_modified) ? fm.files_modified.map(String) : [],
    risk: String(delivery.risk ?? 'medium'),
    human_checkpoint: delivery.human_checkpoint === true || delivery.human_checkpoint === 'merge' || delivery.human_checkpoint === 'review',
    checkpoint: delivery.human_checkpoint === 'review' ? 'review'
      : delivery.human_checkpoint === true || delivery.human_checkpoint === 'merge' ? 'merge' : null,
    // ADR-001 D6: the record that a person approved THIS ticket's risk while
    // approving the ticket set. It is NOT a synonym for human_checkpoint and
    // must never collapse into it: human_checkpoint says "a human must act on
    // this", preauthorized says "the human already did, at plan time". Absent
    // means false, which is the only safe default for a field whose purpose is
    // to authorize an unattended merge. Written here, read by nothing yet.
    preauthorized: delivery.preauthorized === true,
    // default branch is derived from the ticket title (sanitized); an explicit
    // delivery.branch wins but must be a valid git ref chunk
    branch: delivery.branch || recordedLegacyBranch(id)
      || withCurrentKey(recordedName('tickets', id, id), jira, [id], [repo])
      || computedBranch(id, title, ticketType, jira),
    // optional projection into an external tracker (written back by
    // /shipyard:decompose Step 5); pass-through only — never a Gate 2 input
    jira,
    // null = the project's own repo (where .planning/ lives)
    repo,
    declaredWave: Number.isInteger(fm.wave) ? fm.wave : null,
  };
  // @contract: publication refuses these titles; only the row that has one is affected, so the graph stays valid.
  if (hygiene && !['pr-open', 'merged'].includes(deliveryStateRows[id]?.status)) {
    const violations = subjectViolations(title);
    if (violations.length) {
      warnings.push(`${id}: title will be refused at publication — remove ${violations.map(({ rule, excerpt }) => `"${excerpt}" (${rule})`).join(', ')}`);
    }
  }
  if (tickets[id].repo && !REPO_RE.test(tickets[id].repo)) {
    errors.push(`${id}: delivery.repo "${tickets[id].repo}" is not an owner/name slug (e.g. pdffiller/jsfiller)`);
  }
  if (delivery.branch) {
    const explicitBranch = String(delivery.branch);
    const expected = recordedLegacyBranch(id) || computedBranch(id, title, ticketType, jira);
    if (!safeBranch(explicitBranch)) {
      errors.push(`${id}: delivery.branch "${delivery.branch}" contains invalid characters — expected form: ${expected}`);
    } else if (hygiene ? !HYGIENE_BRANCH_RE.test(explicitBranch) : !legacyBranchOk(id, explicitBranch)) {
      errors.push(`${id}: delivery.branch "${delivery.branch}" does not match this project's branch naming rule — expected form: ${expected}`);
    }
  }
  if (!['low', 'medium', 'high'].includes(tickets[id].risk)) {
    errors.push(`${id}: delivery.risk "${tickets[id].risk}" is not one of low|medium|high`);
  }
  // @contract: reject unknown spellings before the boolean graph field could turn them into a false stop.
  if (delivery.human_checkpoint !== undefined && ![true, false, 'review', 'merge'].includes(delivery.human_checkpoint)) {
    errors.push(`${id}: delivery.human_checkpoint must be true, false, review or merge, got ${JSON.stringify(delivery.human_checkpoint)}`);
  }
  // frontmatter.cjs either represents a construct or reports an error, and this
  // is the field where that rule earns its keep: `preauthorized` authorizes a
  // merge nobody watches. A typo read as "not authorized" costs a wait; a typo
  // read as "authorized" merges work no one approved. So only a real boolean
  // passes — `yes`, a quoted "true", a number and an empty value are refused by
  // name rather than quietly becoming false.
  if (delivery.preauthorized !== undefined && typeof delivery.preauthorized !== 'boolean') {
    errors.push(
      `${id}: delivery.preauthorized must be an unquoted true or false, got ${JSON.stringify(delivery.preauthorized)} — ` +
      'this field records a human pre-authorizing an unattended merge, so an unrecognized value is refused instead of ' +
      'being read as either answer'
    );
  }
  // Gate 2 core guarantee: files_modified is what makes the "dependency-unordered
  // tickets never touch the same paths" check (below) meaningful, and it is the
  // executor's scope contract (delivery-rules §4). An empty/missing list silently
  // turns the overlap check into a no-op — so it is a hard error, not a warning.
  if (tickets[id].files.length === 0) {
    errors.push(`${id}: files_modified is empty — Gate 2's file-overlap guarantee and the executor scope both depend on it (delivery-rules §4); list every path the plan touches`);
  } else {
    // Wildcard-free entries that name nothing on disk. Collected in the same
    // pass that already resolves paths for `unreachable_paths`, and surfaced the
    // same way: a WARNING plus a flag, never a gate failure — a plan may
    // legitimately declare a file it is about to CREATE, which is most of what
    // an implementation ticket does. A hard error here would reject exactly
    // those plans. What it catches is the other shape: T-27-08 was dispatched
    // against `plugins/delivery-pipeline/scripts/gen-codex-shipyard.cjs`, which
    // is not where that script lives, so the executor was handed a contract no
    // edit could fulfil and Gate 2 had nothing to say about it.
    const missingPaths = [];
    for (const f of tickets[id].files) {
      // A declaration the matcher cannot answer EXACTLY is an error, not a
      // warning. The same entry decides overlap here, what the scope gate lets
      // through, and which side base-merge keeps on a conflict — and that last
      // one is a mutation. An inexact answer there discarded a ticket's own
      // implementation and exited 0 (audit F01; ADR-004 D1), so the uncertainty
      // is refused at the only place it can still be a decision.
      const parsed = parseDecl(f);
      if (parsed.error) {
        errors.push(
          `${id}: files_modified entry "${f}" is not a declaration the ownership matcher can answer exactly — ` +
          `${parsed.error}. ${GRAMMAR}. The same entry decides Gate 2 overlap, the scope gate and which side ` +
          'base-merge keeps on a conflict, so an inexact declaration is refused here rather than guessed at there.'
        );
      } else if (literalPrefix(f) === '') {
        // The condition is "no leading literal segment", and the message has to
        // say exactly that. It used to say "a bare glob matching everything",
        // which was true only of `**` — and `**` is now a parse ERROR above, so
        // the only entries that reach here are leading-wildcard ones (`*.ts`,
        // `*/x.ts`) that a suffix or a depth still constrains. A warning that
        // overstates what it found is a warning its reader learns to skip.
        warnings.push(
          `${id}: files_modified entry "${f}" begins with a wildcard segment, so it has no literal prefix — ` +
          'its suffix and its depth may still narrow WHAT it matches, but nothing anchors WHERE it applies: ' +
          'every path of that depth whose segments match is claimed, in any directory. Give it a literal leading ' +
          'segment (delivery-rules §4: resolve overlap by a dependency or a re-slice, never by widening globs)'
        );
      }
      if (/#/.test(f)) {
        errors.push(`${id}: files_modified entry "${f}" contains "#" — a YAML trailing comment leaked into the value; move the comment onto its own line`);
      }
      if (escapesRepo(f)) tickets[id].unreachable_paths = true;
      // Only a wildcard-FREE entry can be checked: a glob that matches nothing
      // today is the normal shape of a declaration for files a ticket is about
      // to add, and warning on it would fire on every glob in the graph. The
      // character class is `literalPrefix`'s own, so `dir/**` and `src/*.ts`
      // are excluded here by exactly the rule that excludes them there. A
      // cross-repo ticket is skipped entirely: its paths are relative to
      // ANOTHER repo's root, so this repo's file system says nothing about
      // them (the same boundary state-sync and the overlap check draw).
      if (!tickets[id].repo && !escapesRepo(f) && !/[*?[\]{}]/.test(f)
          && !fs.existsSync(path.join(ROOT, f))) {
        missingPaths.push(f);
      }
    }
    if (missingPaths.length) {
      // Written here, read by nobody yet — and that is a decision, not drift.
      // state-sync PARKS an `unreachable_paths` ticket because such a ticket can
      // never be delivered; a missing declared path is the opposite, since
      // creating the file is usually the work. So there is nothing to park on
      // and no gate to fail: the flag exists so a reader that wants this fact
      // has one place to look, next to the flag it is modelled on.
      tickets[id].missing_paths = true;
      warnings.push(
        `${id}: ${missingPaths.length} wildcard-free files_modified entr${missingPaths.length === 1 ? 'y does' : 'ies do'} ` +
        `not exist in this repo: ${missingPaths.map((f) => `"${f}"`).join(', ')} — fine if the ticket CREATES ` +
        'them, and the signature of a typo or a moved file if it does not (a wrong path is a contract no edit can ' +
        'fulfil: the executor edits nothing the scope gate expects and the ticket cannot pass). Check the spelling ' +
        'against the tree before dispatching.'
      );
    }
    if (tickets[id].unreachable_paths) {
      const outside = tickets[id].files.filter(escapesRepo);
      warnings.push(
        `${id}: ${outside.length} of ${tickets[id].files.length} files_modified entries point OUTSIDE the repo ` +
        `(e.g. "${outside[0]}") — a worktree executor cannot reach them, so this ticket cannot be delivered as ` +
        'written. If the work belongs to another repository, declare `delivery.repo: <owner>/<name>` and list the ' +
        'paths relative to THAT repo. state-sync parks the ticket until then.'
      );
    }
    // A ticket whose paths all live under a top-level directory this repo does
    // not have is the signature of an undeclared foreign-repo ticket — the exact
    // shape that reads as `pending` forever while its PR is green elsewhere.
    if (!tickets[id].repo && !tickets[id].unreachable_paths) {
      const missing = [...new Set(tickets[id].files
        .map((f) => literalPrefix(f).split('/')[0])
        .filter((seg) => seg && !seg.includes('*')))]
        .filter((seg) => !fs.existsSync(path.join(ROOT, seg)));
      if (missing.length && missing.length === new Set(tickets[id].files.map((f) => literalPrefix(f).split('/')[0])).size) {
        warnings.push(
          `${id}: every files_modified path is under "${missing.join('", "')}", which does not exist in this repo — ` +
          'if the ticket targets another repository declare `delivery.repo: <owner>/<name>`, otherwise ignore this ' +
          '(a brand-new top-level directory looks the same). An undeclared foreign ticket can never leave `pending`.'
        );
      }
    }
  }
  // depends_on must be an explicit decomposer decision, not an omission
  // ([] = a legitimate root ticket; a MISSING key is a smell worth surfacing).
  if (!Array.isArray(fm.depends_on)) {
    warnings.push(`${id}: frontmatter has no depends_on[] — declare it explicitly (use [] for a root ticket)`);
  }
  // requirements[] is mandatory (delivery-rules §1). GSD's plan-checker also
  // blocks on it, but the import path (deliver.md Step 0) can materialize plans
  // without GSD ever running — so Gate 2 must own this too, as a hard error.
  if (!Array.isArray(fm.requirements) || fm.requirements.length === 0) {
    errors.push(`${id}: frontmatter has no requirements[] — reference ROADMAP requirement ids; first record an external story as a requirement in ROADMAP.md`);
  } else {
    for (const r of fm.requirements) {
      if (/#/.test(String(r))) {
        errors.push(`${id}: requirements entry "${r}" contains "#" — a YAML trailing comment leaked into the value; move the comment onto its own line`);
      }
    }
  }
}

{
  const byBranch = new Map();
  for (const t of Object.values(tickets)) {
    if (!byBranch.has(t.branch)) byBranch.set(t.branch, []);
    byBranch.get(t.branch).push(t.id);
  }
  for (const [branch, ids] of [...byBranch.entries()].sort()) {
    if (ids.length > 1) {
      errors.push(`DUPLICATE_BRANCH: ${ids.sort().join(', ')} all resolve to branch "${branch}" — rename or re-slice so each ticket's branch is unique`);
    }
  }
}

{
  const config = loadConfig(ROOT);
  if (config.valid === false) errors.push('.planning/config.json is invalid — fix the file before delivery');
  for (const t of Object.values(tickets)) {
    if (config.valid === false || (deliveryStateRows[t.id] || {}).status === 'merged') continue;
    const allowList = repoValue(config, 'verification_commands', t.repo);
    let problems;
    try { problems = inspectPlan(fs.readFileSync(path.join(ROOT, t.file), 'utf8'), allowList); }
    catch (error) { errors.push(`${t.id}: ${t.file}: ${error.message}`); continue; }
    for (const problem of problems) {
      const subject = `${t.id}: ${t.file}: verification command ${problem.command === null ? '' : '`' + problem.command + '` '}`;
      if (problem.kind === 'unmatched'
          || (problem.kind === 'near_miss' && phaseDelivered(tickets, deliveryStateRows, t.id))) {
        warnings.push(`${subject}runs in the sandbox — ${problem.reason}`);
      } else {
        errors.push(`${subject}would be refused by the delivery host — ${problem.reason}`);
      }
    }
  }
}

{
  let tracked = [];
  try {
    tracked = execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
  } catch { tracked = []; }
  const { caseCollisions } = require('./delivery-commit-finalizer.cjs');
  const indices = new Map([[ROOT, tracked]]);
  for (const t of Object.values(tickets)) {
    if ((deliveryStateRows[t.id] || {}).status === 'merged') continue;
    let targetTracked = tracked;
    const target = checkoutOf(t.repo);
    if (target !== ROOT) {
      if (!target) {
        warnings.push(`${t.id}: exact tracked spelling cannot be checked until pipeline.repos maps ${t.repo} to its matching checkout`);
        continue;
      }
      if (!indices.has(target)) {
        try { indices.set(target, execFileSync('git', ['-C', target, 'ls-files', '-z'],
          { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean)); }
        catch { errors.push(`${t.id}: cannot read target repository index at ${target}`); continue; }
      }
      targetTracked = indices.get(target);
    }
    let renames = [];
    try { renames = require('./delivery-commit-finalizer.cjs').caseOnlyRenamesFromPlan(fs.readFileSync(path.join(ROOT, t.file), 'utf8'), t.files); }
    catch (error) { errors.push(`${t.id}: ${error.message}`); }
    for (const pair of renames) {
      if (!targetTracked.includes(pair.from) || targetTracked.includes(pair.to)) errors.push(`${t.id}: case_only_renames must remove an exactly tracked old path and add an untracked spelling`);
    }
    const literal = t.files.map(literalPrefix).filter(Boolean);
    for (const mismatch of caseCollisions(targetTracked.filter(file => !renames.some(pair => pair.from === file)), literal.filter(file => !renames.some(pair => pair.from === file || pair.to === file)))) {
      errors.push(`${t.id}: files_modified path "${mismatch.path}" differs from tracked spelling "${mismatch.existing}"; use git ls-files spelling exactly`);
    }
  }
  const spellings = new Map();
  for (const file of tracked) {
    const parts = file.split('/');
    for (let length = 1; length < parts.length; length += 1) {
      const prefix = parts.slice(0, length).join('/');
      const key = prefix.toLowerCase();
      if (!spellings.has(key)) spellings.set(key, new Set());
      spellings.get(key).add(prefix);
    }
  }
  const twins = [...spellings].filter(([, names]) => names.size > 1);
  if (twins.length) {
    for (const t of Object.values(tickets)) {
      if ((deliveryStateRows[t.id] || {}).status === 'merged') continue;
      const declared = t.files.map((file) => file.toLowerCase());
      for (const [key, names] of twins) {
        if (declared.some((file) => file === key || file.startsWith(key + '/'))) {
          warnings.push(`${t.id}: files_modified touches ${[...names].sort().join(' and ')}, tracked side by side and differing only in letter case — a case-insensitive checkout holds one of them; check the paths the executor really changes`);
        }
      }
    }
  }
}

let projection;
try {
  projection = projectPhaseDependencies(tickets, readIndependentEpics(GRAPH_DIR));
  tickets = projection.tickets;
  errors.push(...projection.errors);
  warnings.push(...projection.warnings);
} catch (error) {
  errors.push(`could not verify epic dependency modes: ${error.code || 'ERROR'}: ${error.message}`);
}
const { order, ancestors, samePhaseParents } = projection || {};

// --- files overlap between dependency-unordered tickets ---
// `mayIntersect` asks the real question — could ANY single path satisfy both
// declarations — where the old `overlaps` compared two pre-wildcard stumps as
// directory prefixes. That was wrong in both directions: `src/foo*.ts` (stump
// `src/foo`) did not contest `src/fooBar.ts`, so a genuine collision passed;
// `src/*.ts` (stump `src`) contested `src/a/b.ts`, so a pair that cannot collide
// was rejected. An entry the matcher cannot parse is excluded here and reported
// as its own error above — `mayIntersect` fails closed, so leaving one in would
// restate that single cause as a contested-path error against every file of every
// unordered ticket.
const ownable = (f) => !parseDecl(f).error;
// A MERGED ticket cannot contest a path: its work has already landed, so there
// is nothing left for it to write and nothing for a future ticket to collide
// with. Without this, a delivered phase owns its files forever — the second
// phase to touch any module is rejected, and the message sent the reader at a
// remedy that does not exist ("RE-SLICE so the path belongs to one phase") for
// a path that legitimately belongs to both, at different times.
//
// Only `merged` qualifies. `branched`/`pr-open`/`ready` are live work with an
// unwritten diff and MUST still contest. The state is state-sync's, rebuilt from
// GitHub; when it is absent, unreadable, or silent about a ticket, that ticket
// is treated as LIVE — a missing file must not quietly switch the gate off.
const mergedIds = new Set(
  Object.entries(deliveryStateRows)
    .filter(([, row]) => row && row.status === 'merged')
    .map(([id]) => id)
);

const advisoryOverlaps = new Set();
if (projection && !projection.errors.length) {
  const contested = new Map();
  const ids = Object.keys(tickets).sort();
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = tickets[ids[i]];
      const b = tickets[ids[j]];
      if (mergedIds.has(a.id) || mergedIds.has(b.id)) continue;
      // Different repositories = different file systems: an identical path in two
      // repos is not a conflict, and treating it as one would force a bogus
      // dependency between a backend and a frontend ticket.
      if ((a.repo || null) !== (b.repo || null)) continue;
      const advisory = !samePhase(a, b) &&
        (a.dependency_mode === 'independent' || b.dependency_mode === 'independent');
      if (!advisory && (ancestors[a.id].has(b.id) || ancestors[b.id].has(a.id))) continue;
      for (const fa of a.files.filter(ownable)) {
        for (const fb of b.files.filter(ownable)) {
          if (mayIntersect(fa, fb)) {
            const key = fa === fb ? fa : `${fa} ~ ${fb}`;
            if (advisory) {
              advisoryOverlaps.add(`independent cross-phase overlap "${key}" in ${a.repo || 'this repo'} — `
                + `${a.id} (phase ${a.phase}) and ${b.id} (phase ${b.phase}); the later merger refreshes against `
                + 'the current integration branch, stops for conflicts to be resolved, and reruns checks and reviews on the combined head');
              continue;
            }
            // Group by the CONTESTED PATH, not by the ticket pair. Reporting
            // every (pair × file) restates one fact once per combination: a
            // single hot file touched by four tickets produced six lines, and a
            // real graph produced 52 errors that were really a handful of files.
            // A gate whose output cannot be read is a gate that gets skimmed.
            const entry = contested.get(key) || { ids: new Set(), phases: new Set(), samePhase: false };
            entry.ids.add(a.id); entry.ids.add(b.id);
            entry.phases.add(String(a.phase)); entry.phases.add(String(b.phase));
            if (samePhase(a, b)) entry.samePhase = true;
            contested.set(key, entry);
          }
        }
      }
    }
  }

  // @contract: merge-on-land downgrades only cross-phase clashes; an unordered same-phase pair stays an error.
  const contentionMode = loadConfig(ROOT).config.cross_phase_contention;
  const phaseOrder = (x, y) => Number(x) - Number(y) || String(x).localeCompare(String(y));
  for (const [path_, { ids, phases, samePhase }] of [...contested.entries()].sort()) {
    const who = [...ids].sort().join(', ');
    if (contentionMode === 'merge-on-land' && phases.size > 1 && !samePhase) {
      const order = [...phases].sort(phaseOrder);
      warnings.push(`contested path "${path_}" — ${who} span phases ${order.join('/')}; merge-on-land: phase ${order[0]} lands first, `
        + `and each later phase (${order.slice(1).join(', ')}) adapts when the earlier epic lands — deliver merges the default branch `
        + 'into its epic (epic-branch.sh refresh) and its PRs, CI and phase reviews run against the merged head; '
        + 'a conflict in that merge stops for a person');
      continue;
    }
    // The remedy depends on whether the clash crosses a phase boundary, and
    // getting this wrong sends the reader into a construct the conveyor warns
    // about: a cross-phase dependency cannot cascade (delivery-rules §7), so
    // "add a dependency" is advice that only works inside one phase.
    const remedy = phases.size > 1
      ? `these tickets span phases ${[...phases].sort().join('/')}, and a cross-phase dependency cannot cascade (there is no shared branch to stack on) — RE-SLICE so the path belongs to one phase, do not wire a dependency across them`
        + (samePhase ? '' : ', or set delivery_pipeline.cross_phase_contention to merge-on-land so the later phase adapts when the earlier epic lands')
      : 'add a dependency between them, or re-slice';
    errors.push(`contested path "${path_}" — ${who} are dependency-unordered but all touch it; ${remedy}`);
  }
}

// --- risk policy ---
for (const t of Object.values(tickets)) {
  if (t.risk === 'high' && !t.human_checkpoint) {
    errors.push(`${t.id}: risk is high but delivery.human_checkpoint is not true`);
  }
  // Pre-authorization is an answer to a question this ticket must actually ask.
  // Without a declared checkpoint there is no stop to authorize, so the field
  // would record an approval that means nothing — and a later reader could take
  // it for one that does. Say so at plan time instead of ignoring it.
  if (t.preauthorized && !t.human_checkpoint) {
    errors.push(
      `${t.id}: delivery.preauthorized is true but delivery.human_checkpoint is not — pre-authorization records a ` +
      'human approving a stop THIS ticket declares, and there is no such stop here; either declare ' +
      'human_checkpoint: true or drop preauthorized'
    );
  }
}

const phaseMembers = new Map();
for (const [id, t] of Object.entries(tickets)) {
  const phase = String(t.phase);
  if (!phaseMembers.has(phase)) phaseMembers.set(phase, []);
  phaseMembers.get(phase).push(id);
}
// @contract: criterion_gate is kept once written; undefined means no evidence yet, so no field is written.
function criterionGate(phase, ids) {
  const epics = previousView.epics || {};
  const known = Object.hasOwn(epics, phase);
  if (typeof epics[phase]?.criterion_gate === 'boolean') return epics[phase].criterion_gate;
  let cause = 'has no local delivery evidence';
  try {
    if (ids.some((id) => mergedIds.has(id))) return false;
    if (phaseHasRecordedMerge(ROOT, [...new Set(ids.map((id) => tickets[id].phaseDir))])) return false;
    if ((!known && !previousViewUnreadable) || deliveryStateRead) return true;
  } catch (error) {
    cause = `has no readable delivery evidence (${error.message})`;
  }
  warnings.push(`phase ${phase} ${cause}, so the old rules apply to this run and the next run decides`);
  return undefined;
}
const criterionGates = new Map();
const newlyRecorded = [];
// @contract: an id is cited only as a whole token: no letter, digit, "_" or "-" on either side.
const citesId = (criterion, id) => new RegExp(
  `(?<![\\p{L}\\p{N}_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_-])`, 'u').test(criterion);
for (const [phase, ids] of phaseMembers) {
  const gate = criterionGate(phase, ids);
  if (gate === undefined) continue;
  criterionGates.set(phase, gate);
  const row = previousView.epics?.[phase];
  if (row && typeof row.criterion_gate !== 'boolean') newlyRecorded.push(phase);
}
const quotedLine = (line) => {
  let quoted = '';
  for (const point of line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')) {
    if (Buffer.byteLength(quoted + point) > 120) break;
    quoted += point;
  }
  return quoted;
};
for (const [phase, gate] of criterionGates) {
  if (!gate) continue;
  let listed = 0;
  for (const id of phaseMembers.get(phase)) {
    const content = planTexts.get(id);
    const criteria = planAcceptanceCriteria(content);
    listed += criteria.length;
    if (!criteria.length) {
      errors.push(`${tickets[id].file}: lists no acceptance criterion — add list items under "## Acceptance criteria" that cite the plan's requirement ids`);
    } else {
      for (const req of planRequirements.get(id)) {
        if (criteria.some((criterion) => citesId(criterion, req))) continue;
        errors.push(`${tickets[id].file}: requirement ${req} is cited by no acceptance criterion — add a list item under "## Acceptance criteria" that names ${req}`);
      }
    }
    for (const line of planUnlistedCriteriaText(content)) {
      warnings.push(`${tickets[id].file}: a criteria section holds text that is not read as a criterion, starting "${quotedLine(line)}" — only list items are judged`);
    }
  }
  if (listed > CRITERIA_MAX) {
    errors.push(`phase ${phase} lists ${listed} acceptance criteria; one final review supports at most ${CRITERIA_MAX} — split the phase`);
  }
}
// @contract: a gated phase carries every id on its ROADMAP requirement line; no file, heading or line checks nothing.
const roadmapPhases = new Map();
for (const [phase, ids] of phaseMembers) {
  const match = phase.match(/^(?:phase[-_ ]*)?(\d+)(?!\.?\d)/i);
  if (!match) continue;
  const row = roadmapPhases.get(Number(match[1])) || { gated: true, carried: new Set() };
  row.gated &&= criterionGates.get(phase) === true;
  for (const id of ids) for (const req of planRequirements.get(id)) row.carried.add(req);
  roadmapPhases.set(Number(match[1]), row);
}
const gatedPhases = [...roadmapPhases].filter(([, row]) => row.gated).sort(([a], [b]) => a - b);
if (gatedPhases.length) {
  let roadmap = '';
  try {
    roadmap = parseRoadmap(fs.readFileSync(path.join(ROOT, '.planning', 'ROADMAP.md'), 'utf8')).clean;
  } catch (error) {
    if (error.code !== 'ENOENT') errors.push(`.planning/ROADMAP.md cannot be read, so phase requirements cannot be checked: ${error.message}`);
  }
  for (const [number, { carried }] of gatedPhases) {
    for (const req of new Set(parsePhaseRequirements(roadmap, number))) {
      if (carried.has(req)) continue;
      errors.push(`phase ${number}: ROADMAP requirement ${req} is in no plan — add it to requirements[] of a plan in this phase and cite it in an acceptance criterion`);
    }
  }
}
if (newlyRecorded.length) {
  warnings.push(`criterion_gate was recorded for phase(s) ${newlyRecorded.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(', ')} — ` +
    'the tracked graph (.planning/graph/tickets.json and tickets.yaml) changed and must be committed before delivery');
}

if (errors.length) {
  console.error(`validate-graph: INVALID (${errors.length} error(s))`);
  for (const e of errors) console.error(`  - ${e}`);
  for (const warning of advisoryOverlaps) console.error(`  warning: ${warning}`);
  process.exit(1);
}

// `wave` in the frontmatter is documentation for the human reader; the graph is
// authoritative. Surface a disagreement instead of silently overriding it.
for (const id of order) {
  const { declaredWave, wave } = tickets[id];
  if (declaredWave != null && declaredWave !== wave) {
    warnings.push(`${id}: frontmatter wave: ${declaredWave} disagrees with the computed dependency depth ${wave} — the graph wins; fix the frontmatter`);
  }
}

// --- epic integration branches (epic-stacked delivery) ---
// One epic branch per phase, cut from the repo default branch at delivery time.
// Root tickets PR into the epic; a dependent ticket cascades — it PRs into its
// primary same-phase parent's branch, so the flow never blocks on a merge. The
// final PR is epic -> default branch. `base` is left null here: the runtime
// (epic-branch.sh / state-sync) resolves the real default branch (main|master).
const epics = {};
for (const id of order) {
  const t = tickets[id];
  if (!epics[t.phase]) epics[t.phase] = { phaseDir: t.phaseDir, repos: [], jira: t.jira || null };
  else {
    if (epics[t.phase].phaseDir !== t.phaseDir) {
      warnings.push(`phase ${t.phase} spans two directories (${epics[t.phase].phaseDir}, ${t.phaseDir}) — the epic branch is cut from the first one; keep one directory per phase`);
    }
    if (!epics[t.phase].jira && t.jira) epics[t.phase].jira = t.jira;
  }
  // One epic branch NAME per phase, but it has to exist in every repo the phase
  // touches — each repo integrates its own slice through its own epic PR.
  if (!epics[t.phase].repos.includes(t.repo || null)) epics[t.phase].repos.push(t.repo || null);
}
{
  const epicConfig = loadConfig(ROOT);
  const configured = epicConfig.valid === false ? {} : epicConfig.config.epic_jira;
  for (const w of epicConfig.warnings) if (w.includes('epic_jira')) warnings.push(w);
  for (const [phase, e] of Object.entries(epics)) {
    const key = epicJiraFor(configured, phase, e.phaseDir);
    if (key) e.jira = key;
  }
  for (const name of Object.keys(configured)) {
    const matched = Object.entries(epics).some(([phase, e]) => epicJiraFor({ [name]: 1 }, phase, e.phaseDir) === 1);
    if (!matched) warnings.push(`delivery_pipeline.epic_jira."${name}" matches no phase in the graph (phases: ${Object.entries(epics).map(([phase, e]) => `${phase} / ${e.phaseDir}`).join(', ')})`);
  }
}
for (const [phase, e] of Object.entries(epics)) {
  e.base = null;
  const phaseTickets = order.filter((id) => String(tickets[id].phase) === phase);
  e.branch = withCurrentKey(recordedName('epics', phase, `phase ${phase}`), e.jira, phaseTickets, e.repos) || (hygiene
    ? `feat/${e.jira ? `${e.jira}-` : ''}${e.phaseDir.replace(/^\d+-?/, '')}`
    : `epic/${e.phaseDir}`);
}
for (const id of order) {
  const t = tickets[id];
  t.epic = epics[t.phase].branch;
  t.pr_base ??= t.epic;
  const same = samePhaseParents[id];
  if (t.cross_repo_deps.length) {
    warnings.push(
      `${id}: dependency on ${t.cross_repo_deps.join(', ')} crosses a repository boundary (${t.repo || 'this repo'} ← ` +
      `${t.cross_repo_deps.map((d) => tickets[d].repo || 'this repo').join('/')}) — branches do not cascade across repos, so ` +
      `${id} waits for the parent's PR to MERGE and then PRs into its own epic. Slice contract changes so the consumer ` +
      'side can be written against the agreed shape instead of waiting.'
    );
  }
  if (same.length > 1) {
    warnings.push(
      `${id}: ${same.length} same-phase parents (${same.join(', ')}) — the cascade bases on ${t.primary_parent}; each other parent is merged in from the epic, or from its live branch while it is still open, and ${id} merges only after they land in the epic. Linearize the chain if ${id} needs every parent's code at once.`
    );
  }
  for (const d of same) {
    const tFiles = t.files.filter(ownable);
    const dFiles = tickets[d].files.filter(ownable);
    if (!tFiles.some((fa) => dFiles.some((fb) => mayIntersect(fa, fb)))) {
      warnings.push(
        `${id}: depends_on ${d} shares no files_modified with it — if ${id} does not need ${d}'s code, drop the dependency (ordering alone is not a depends_on; it serializes waves and pr_base)`
      );
    }
  }
  if (t.cross_phase_deps.length) {
    warnings.push(
      `${id}: cross-phase dependency on ${t.cross_phase_deps.join(', ')} — it cannot cascade through an epic, so ${id} stays blocked until phase ${t.cross_phase_deps.map((d) => tickets[d].phase).join('/')} has landed on the default branch. Prefer same-phase slicing.`
    );
  }
}

fs.mkdirSync(GRAPH_DIR, { recursive: true });
const view = {
  generated_by: 'validate-graph.cjs — do not edit by hand',
  epics: {},
  tickets: {},
};
for (const [phase, e] of Object.entries(epics)) {
  view.epics[phase] = { branch: e.branch, base: e.base, repos: e.repos, phaseDir: e.phaseDir, jira: e.jira };
  if (criterionGates.has(phase)) view.epics[phase].criterion_gate = criterionGates.get(phase);
}
for (const id of order) {
  const t = tickets[id];
  view.tickets[id] = {
    title: t.title,
    plan: t.file,
    phase: t.phase,
    repo: t.repo,
    wave: t.wave,
    declared_depends_on: t.declared_depends_on,
    depends_on: t.depends_on,
    dependency_mode: t.dependency_mode,
    dependency_epoch: t.dependency_epoch,
    cross_phase_deps: t.cross_phase_deps,
    cross_repo_deps: t.cross_repo_deps,
    unreachable_paths: t.unreachable_paths === true,
    missing_paths: t.missing_paths === true,
    files: t.files,
    risk: t.risk,
    type: t.type,
    human_checkpoint: t.human_checkpoint,
    checkpoint: t.checkpoint,
    preauthorized: t.preauthorized,
    branch: t.branch,
    epic: t.epic,
    primary_parent: t.primary_parent,
    pr_base: t.pr_base,
    jira: t.jira,
  };
}
fs.writeFileSync(path.join(GRAPH_DIR, 'tickets.json'), JSON.stringify(view, null, 2) + '\n');

// The YAML view is a convenience mirror, but it must still PARSE: an unquoted
// glob (`src/**/*.ts`) starts with a YAML alias indicator and a title with a
// quote breaks the document. Everything goes through one conservative quoter.
function yamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  const plainSafe = /^[A-Za-z][A-Za-z0-9 ._/-]*$/.test(s) &&
    !/^(true|false|null|yes|no|on|off)$/i.test(s) &&
    !/\s$/.test(s);
  return plainSafe ? s : `'${s.replace(/'/g, "''")}'`;
}
const yamlList = (arr) => `[${arr.map(yamlScalar).join(', ')}]`;

const yaml = [`# ${view.generated_by}`, 'epics:'];
for (const [phase, e] of Object.entries(view.epics)) {
  yaml.push(`  ${yamlScalar(phase)}:`);
  yaml.push(`    branch: ${yamlScalar(e.branch)}`);
  yaml.push(`    repos: ${yamlList(e.repos || [null])}`);
  yaml.push(`    phaseDir: ${yamlScalar(e.phaseDir)}`);
  yaml.push(`    jira: ${yamlScalar(e.jira)}`);
}
yaml.push('tickets:');
for (const [id, t] of Object.entries(view.tickets)) {
  yaml.push(`  ${yamlScalar(id)}:`);
  yaml.push(`    title: ${yamlScalar(t.title)}`);
  yaml.push(`    plan: ${yamlScalar(t.plan)}`);
  yaml.push(`    phase: ${yamlScalar(t.phase)}`);
  yaml.push(`    repo: ${yamlScalar(t.repo)}`);
  yaml.push(`    wave: ${t.wave}`);
  yaml.push(`    declared_depends_on: ${yamlList(t.declared_depends_on)}`);
  yaml.push(`    depends_on: ${yamlList(t.depends_on)}`);
  yaml.push(`    dependency_mode: ${yamlScalar(t.dependency_mode)}`);
  yaml.push(`    dependency_epoch: ${yamlScalar(t.dependency_epoch)}`);
  yaml.push(`    cross_phase_deps: ${yamlList(t.cross_phase_deps)}`);
  yaml.push(`    cross_repo_deps: ${yamlList(t.cross_repo_deps)}`);
  yaml.push(`    files: ${yamlList(t.files)}`);
  yaml.push(`    risk: ${yamlScalar(t.risk)}`);
  yaml.push(`    human_checkpoint: ${t.human_checkpoint}`);
  yaml.push(`    checkpoint: ${yamlScalar(t.checkpoint)}`);
  yaml.push(`    preauthorized: ${t.preauthorized}`);
  yaml.push(`    branch: ${yamlScalar(t.branch)}`);
  yaml.push(`    epic: ${yamlScalar(t.epic)}`);
  yaml.push(`    primary_parent: ${yamlScalar(t.primary_parent)}`);
  yaml.push(`    pr_base: ${yamlScalar(t.pr_base)}`);
  yaml.push(`    jira: ${yamlScalar(t.jira)}`);
}
fs.writeFileSync(path.join(GRAPH_DIR, 'tickets.yaml'), yaml.join('\n') + '\n');

const maxWave = order.length ? Math.max(...order.map((id) => tickets[id].wave)) : 0;
console.log(`validate-graph: OK — ${order.length} ticket(s), ${maxWave} wave(s)`);
for (const w of warnings) console.log(`  warning: ${w}`);
for (const warning of advisoryOverlaps) console.log(`  warning: ${warning}`);
console.log('wrote .planning/graph/tickets.json and tickets.yaml');
