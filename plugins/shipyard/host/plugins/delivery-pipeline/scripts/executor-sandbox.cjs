'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DOMAIN_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_ENTRIES = 32;
const SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const GRANT_FIELDS = ['cache_read', 'loopback', 'unix_sockets'];
const SANDBOX_LAYERS = ['claude', 'codex', 'verifier'];
const CACHE_ROOTS = [['.cache'], ['Library', 'Caches'], ['.npm']];
// @security: the cache environment is this closed table; config never supplies a variable name or a value.
const CACHE_ENV = [['COREPACK_HOME', ['.cache', 'node', 'corepack']], ['npm_config_cache', ['.npm']]];
const CACHE_ENV_NAMES = Object.freeze(CACHE_ENV.map(([name]) => name));
const CREDENTIAL_NAMES = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', 'gcloud', 'gh', '.netrc', '.npmrc', '.yarnrc.yml',
  '.git-credentials', 'auth.json', 'credentials', 'credentials.toml', 'credentials.json',
]);

function refusal(message) {
  const error = new Error('executor-sandbox: ' + message);
  error.code = 'EXECUTOR_SANDBOX_INVALID';
  return error;
}

function stringListError(key, value) {
  if (Array.isArray(value) && value.length <= MAX_ENTRIES && value.every((item) => typeof item === 'string' && item.trim())) return null;
  return `${key} must be an array of at most ${MAX_ENTRIES} non-empty strings`;
}

function plainPathError(entry) {
  if (!(path.isAbsolute(entry) || entry.startsWith('~/'))) return 'must be absolute or start with ~/';
  if (/[*?[\]{}]/.test(entry)) return 'must be a plain path, not a glob';
  if (entry.split(/[\\/]/).includes('..')) return 'must not contain ..';
  return null;
}

function expandHome(entry, home) {
  return entry.startsWith('~/') ? path.join(home, entry.slice(2)) : entry;
}

function shapeError(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'must be an object with allow_write and/or allowed_domains';
  const extra = Object.keys(value).find((key) => !['allow_write', 'allowed_domains'].includes(key));
  if (extra) return `has unknown field "${extra}"`;
  for (const key of ['allow_write', 'allowed_domains']) {
    const error = value[key] === undefined ? null : stringListError(key, value[key]);
    if (error) return error;
  }
  for (const entry of value.allow_write || []) {
    const error = plainPathError(entry);
    if (error) return `allow_write entry "${entry}" ${error}`;
  }
  for (const entry of value.allowed_domains || []) {
    if (!DOMAIN_RE.test(entry)) return `allowed_domains entry "${entry}" must be a lowercase host name or *.domain`;
  }
  return null;
}

function normalizeConfig(value) {
  const error = shapeError(value);
  if (error) return { ok: false, error };
  return {
    ok: true,
    value: {
      allow_write: [...new Set(value.allow_write || [])],
      allowed_domains: [...new Set(value.allowed_domains || [])],
    },
  };
}

function realpathClosest(target) {
  const missing = [];
  let current = path.resolve(target);
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...missing.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missing.reverse());
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function gitCommonDir(worktree) {
  try {
    return execFileSync('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch { return null; }
}

function protectedRoots({ home, worktree, extra }) {
  const roots = [
    path.join(home, '.claude'), path.join(home, '.codex'), path.join(home, '.ssh'), path.join(home, '.gnupg'),
    path.join(home, '.config', 'gh'), path.join(home, '.config', 'git'), path.join(home, '.gitconfig'),
    path.join(home, '.local', 'state', 'shipyard'), path.join(home, '.agents'),
  ];
  const common = worktree && gitCommonDir(worktree);
  if (common) roots.push(common, path.dirname(common));
  return [...roots, ...(extra || [])].filter(Boolean).map(realpathClosest);
}

// @security: an allowance may neither contain nor sit inside a host-owned root, $HOME, or the worktree's ancestors.
function resolveExecutorSandbox(config, options = {}) {
  if (config === null || config === undefined) return { allowWrite: [], allowedDomains: [] };
  const normalized = normalizeConfig(config);
  if (!normalized.ok) throw refusal('delivery_pipeline.executor_sandbox ' + normalized.error);
  const home = realpathClosest(options.home || os.homedir());
  const worktree = options.worktree ? realpathClosest(options.worktree) : null;
  const roots = protectedRoots({ home, worktree, extra: options.protectedPaths });
  const allowWrite = normalized.value.allow_write.map((entry) => {
    const resolved = realpathClosest(expandHome(entry, home));
    if (resolved === path.parse(resolved).root || within(resolved, home)) {
      throw refusal(`allow_write entry "${entry}" resolves to ${resolved}, which contains the home directory`);
    }
    if (worktree && within(resolved, worktree)) {
      throw refusal(`allow_write entry "${entry}" resolves to ${resolved}, which contains the ticket worktree`);
    }
    const clash = roots.find((root) => within(root, resolved) || within(resolved, root));
    if (clash) throw refusal(`allow_write entry "${entry}" overlaps the host-owned path ${clash}`);
    return resolved;
  });
  return { allowWrite: [...new Set(allowWrite)], allowedDomains: normalized.value.allowed_domains.slice() };
}

function grantError(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'must be an object with cache_read, loopback and/or unix_sockets';
  const extra = Object.keys(entry).find((key) => !GRANT_FIELDS.includes(key));
  if (extra) return `has unknown field "${extra}"`;
  const list = entry.cache_read === undefined ? null : stringListError('cache_read', entry.cache_read);
  if (list) return list;
  const flag = ['loopback', 'unix_sockets'].find((key) => entry[key] !== undefined && typeof entry[key] !== 'boolean');
  return flag ? `${flag} must be true or false` : null;
}

// @contract: an invalid entry is dropped whole with a warning; null means no entry survived.
function normalizeSandboxGrants(value, warn) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    warn('delivery_pipeline.sandbox_grants must be an object keyed by "owner/repo" — ignored');
    return null;
  }
  const grants = [];
  for (const [slug, entry] of Object.entries(value)) {
    const error = SLUG_RE.test(slug) ? grantError(entry) : 'is not an owner/repo slug (there is no default entry)';
    if (error) {
      warn(`delivery_pipeline.sandbox_grants."${slug}" ${error} — ignored`);
      continue;
    }
    grants.push([slug, {
      cache_read: [...new Set(entry.cache_read || [])],
      loopback: entry.loopback === true,
      unix_sockets: entry.unix_sockets === true,
    }]);
  }
  return grants.length ? Object.fromEntries(grants) : null;
}

function credentialComponent(resolved, home) {
  const belowHome = within(home, resolved);
  const base = belowHome ? home : path.parse(resolved).root;
  const parts = path.relative(base, resolved).split(path.sep);
  const index = parts.findIndex((part) => CREDENTIAL_NAMES.has(part.toLowerCase()));
  if (index < 0) return null;
  const component = path.join(base, ...parts.slice(0, index + 1));
  return belowHome ? '~/' + path.relative(home, component) : component;
}

function overlaps(left, right) {
  const [a, b] = [left.toLowerCase(), right.toLowerCase()];
  return within(a, b) || within(b, a);
}

// @security: judge only the entry's own resolved path; never list or read what the directory contains.
function resolveCacheRead(entry, { home, roots, denied }) {
  const reject = (reason) => refusal(`delivery_pipeline.sandbox_grants cache_read entry "${entry}" ${reason}`);
  const syntax = plainPathError(entry);
  if (syntax) throw reject(syntax);
  let resolved;
  let directory;
  try {
    resolved = fs.realpathSync(expandHome(entry, home));
    directory = fs.statSync(resolved).isDirectory();
  } catch (error) {
    throw reject(`does not resolve to an existing directory (${error.code})`);
  }
  const credential = credentialComponent(resolved, home);
  if (credential) throw reject(`is or lies inside the credential path ${credential}`);
  const at = `resolves to ${resolved}, which`;
  if (within(resolved, home)) throw reject(`${at} is or contains the home directory`);
  if (roots.some((root) => within(resolved, root))) throw reject(`${at} is or contains a whole tool cache root`);
  if (!roots.some((root) => within(root, resolved))) throw reject(`${at} is not below a tool cache root`);
  if (!directory) throw reject(`${at} is not a directory`);
  const clash = denied.find((root) => overlaps(root, resolved));
  if (clash) throw reject(`overlaps the host-owned or ticket path ${clash}`);
  return resolved;
}

function resolveCacheReads(entries, options) {
  if (!entries.length) return { cacheRead: [], cacheEnv: {} };
  const home = realpathClosest(options.home || os.homedir());
  const worktree = options.worktree ? realpathClosest(options.worktree) : null;
  // @security: a cache root linked to $HOME or above is no root at all.
  const roots = CACHE_ROOTS.map((parts) => realpathClosest(path.join(home, ...parts))).filter((root) => !within(root, home));
  const denied = [...protectedRoots({ home, worktree, extra: options.protectedPaths }), worktree].filter(Boolean);
  const cacheRead = [...new Set(entries.map((entry) => resolveCacheRead(entry, { home, roots, denied })))];
  const cacheEnv = Object.fromEntries(CACHE_ENV
    .map(([name, parts]) => [name, realpathClosest(path.join(home, ...parts))])
    .filter(([, base]) => !within(base, home) && cacheRead.some((resolved) => within(base, resolved))));
  return { cacheRead, cacheEnv };
}

// @contract: returns null for no grant; otherwise each field not granted is an empty list, empty map or false.
function resolveSandboxGrant(config, options = {}) {
  const { repo, layer, readOnly, platform = process.platform } = options;
  const warn = options.warn || ((message) => process.stderr.write(message + '\n'));
  if (!SANDBOX_LAYERS.includes(layer)) {
    throw refusal(`sandbox grant layer must be one of ${SANDBOX_LAYERS.join(', ')}, not ${layer}`);
  }
  const source = config && config.config && Array.isArray(config.warnings) ? config.config : config;
  if (readOnly || !source || !source.sandbox_grants || typeof repo !== 'string' || !repo) return null;
  const grants = normalizeSandboxGrants(source.sandbox_grants, warn) || {};
  const slug = repo.toLowerCase();
  // @security: match the exact slug only; there is no default entry.
  const keys = Object.keys(grants).filter((key) => key.toLowerCase() === slug);
  if (keys.length > 1) throw refusal(`delivery_pipeline.sandbox_grants names ${slug} more than once: ${keys.join(', ')}`);
  if (!keys.length) return null;
  const entry = grants[keys[0]];
  const named = GRANT_FIELDS.filter((field) => (field === 'cache_read' ? entry.cache_read.length > 0 : entry[field]));
  if (!named.length) return null;
  const mac = platform === 'darwin';
  if (!mac && layer !== 'verifier') {
    warn(`sandbox grant for ${slug}: layer ${layer} is not granted ${named.join(', ')} on ${platform}: `
      + 'no CI fixture proves this layer\'s executor sandbox on Linux, and Linux has no socket grant');
    return null;
  }
  if (!mac && entry.unix_sockets) {
    warn(`sandbox grant for ${slug}: layer ${layer} is not granted unix_sockets on ${platform}: Linux has no socket grant`);
  }
  const unixSockets = mac && entry.unix_sockets;
  const { cacheRead, cacheEnv } = resolveCacheReads(entry.cache_read, options);
  if (!cacheRead.length && !entry.loopback && !unixSockets) return null;
  return Object.freeze({
    repo: slug,
    cacheRead: Object.freeze(cacheRead),
    cacheEnv: Object.freeze(cacheEnv),
    loopback: entry.loopback,
    unixSockets,
  });
}

function ticketRepoSlug(ticket, worktree) {
  if (ticket && ticket.repo) return typeof ticket.repo === 'string' ? ticket.repo : null;
  if (!worktree) return null;
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[name];
  let origin;
  try {
    origin = execFileSync('git', ['-C', worktree, 'remote', 'get-url', 'origin'],
      { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
  return require('./repo-resolve.cjs').normalizeOrigin(origin);
}

// @contract: the Codex launcher and its receipt check both build permission arguments here and compare them exactly.
function codexPermissionArgs({
  profile, parent, protectedPaths, readOnlyPaths = [], writePaths = [], readPaths = [], socketPaths = [],
  loopback = false, proxy = false,
}) {
  const rule = (entry, access) => `${JSON.stringify(entry)}=${JSON.stringify(access)}`;
  const set = (key, value) => ['--config', `permissions.${profile}.${key}=${value}`];
  const filesystem = [
    ...protectedPaths.map((entry) => rule(entry, readOnlyPaths.includes(entry) ? 'read' : 'deny')),
    ...writePaths.map((entry) => rule(entry, 'write')),
    ...readPaths.filter((entry) => !writePaths.includes(entry)).map((entry) => rule(entry, 'read')),
  ];
  const network = [
    'enabled=true',
    ...(loopback ? ['allow_local_binding=true'] : []),
    ...(socketPaths.length ? [`unix_sockets={${socketPaths.map((entry) => rule(entry, 'allow')).join(',')}}`] : []),
  ];
  return [
    '--config', `default_permissions=${JSON.stringify(profile)}`,
    ...set('extends', JSON.stringify(parent)),
    ...set('filesystem', `{${filesystem.join(',')}}`),
    ...(loopback || socketPaths.length ? set('network', `{${network.join(',')}}`) : []),
    ...(proxy ? ['--config', 'features.network_proxy.enabled=true'] : []),
  ];
}

module.exports = Object.freeze({
  normalizeConfig, resolveExecutorSandbox, normalizeSandboxGrants, resolveSandboxGrant, ticketRepoSlug,
  codexPermissionArgs, CACHE_ENV_NAMES, DOMAIN_RE,
});
