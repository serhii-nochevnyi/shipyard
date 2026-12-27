'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, done, assert } = require('./assert-harness.cjs');
const { normalizeConfig, resolveExecutorSandbox, resolveSandboxGrant, ticketRepoSlug, CACHE_ENV_NAMES } =
  require('../../plugins/delivery-pipeline/scripts/executor-sandbox.cjs');
const { loadConfig } = require('../../plugins/delivery-pipeline/scripts/pipeline-config.cjs');

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-executor-sandbox-')));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  const worktree = path.join(base, 'wt', 'T-1');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'root');
  git(repo, 'worktree', 'add', '-q', '-b', 'ticket/T-1', worktree);
  return { base, home, repo, worktree };
}

const refused = (pattern) => (error) => error.code === 'EXECUTOR_SANDBOX_INVALID' && pattern.test(error.message);

test('config shape: arrays of plain absolute or home paths and lowercase host names', () => {
  assert.deepEqual(normalizeConfig({ allow_write: ['~/.cache/pnpm', '/opt/cache', '/opt/cache'], allowed_domains: ['registry.npmjs.org', '*.npmjs.org'] }),
    { ok: true, value: { allow_write: ['~/.cache/pnpm', '/opt/cache'], allowed_domains: ['registry.npmjs.org', '*.npmjs.org'] } });
  assert.deepEqual(normalizeConfig({}), { ok: true, value: { allow_write: [], allowed_domains: [] } });
  for (const bad of [[], 'x', { other: [] }, { allow_write: 'x' }, { allow_write: ['relative'] }, { allow_write: ['/opt/*'] },
    { allow_write: ['/opt/../etc'] }, { allowed_domains: ['*'] }, { allowed_domains: ['https://npmjs.org'] },
    { allowed_domains: ['Registry.NPMJS.org'] }, { allowed_domains: ['localhost'] }]) {
    assert.equal(normalizeConfig(bad).ok, false, JSON.stringify(bad));
  }
});

test('loadConfig keeps a valid executor_sandbox and warns about an invalid one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-executor-sandbox-config-'));
  try {
    fs.mkdirSync(path.join(root, '.planning'));
    const write = (value) => fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ delivery_pipeline: { executor_sandbox: value } }));
    write({ allow_write: ['~/.cache/node/corepack'], allowed_domains: ['registry.npmjs.org'] });
    assert.deepEqual(loadConfig(root).config.executor_sandbox, { allow_write: ['~/.cache/node/corepack'], allowed_domains: ['registry.npmjs.org'] });
    write({ allow_write: ['cache'] });
    const loaded = loadConfig(root);
    assert.equal(loaded.config.executor_sandbox, null);
    assert.ok(loaded.warnings.some((warning) => warning.includes('executor_sandbox')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('resolution expands home paths and accepts unrelated caches', () => {
  const f = fixture();
  try {
    assert.deepEqual(resolveExecutorSandbox(null, { home: f.home, worktree: f.worktree }), { allowWrite: [], allowedDomains: [] });
    const resolved = resolveExecutorSandbox({ allow_write: ['~/.cache/node/corepack', '~/.local/state/fnm_multishells', path.join(f.base, 'opt')],
      allowed_domains: ['registry.npmjs.org'] }, { home: f.home, worktree: f.worktree });
    assert.deepEqual(resolved.allowWrite, [path.join(f.home, '.cache/node/corepack'), path.join(f.home, '.local/state/fnm_multishells'), path.join(f.base, 'opt')]);
    assert.deepEqual(resolved.allowedDomains, ['registry.npmjs.org']);
  } finally { fs.rmSync(f.base, { recursive: true, force: true }); }
});

test('resolution refuses paths that contain or enter host-owned roots', () => {
  const f = fixture();
  const resolve = (entry, extra) => resolveExecutorSandbox({ allow_write: [entry] }, { home: f.home, worktree: f.worktree, protectedPaths: extra });
  try {
    assert.throws(() => resolve('/'), refused(/home directory/));
    assert.throws(() => resolve('~/'), refused(/home directory/));
    assert.throws(() => resolve(f.base), refused(/home directory/));
    assert.throws(() => resolve(path.join(f.base, 'wt')), refused(/ticket worktree/));
    for (const entry of ['~/.ssh', '~/.ssh/keys', '~/.gnupg', '~/.claude', '~/.codex', '~/.config/gh', '~/.local/state/shipyard/claude', '~/.local/state', '~/.gitconfig']) {
      assert.throws(() => resolve(entry), refused(/host-owned/), entry);
    }
    assert.throws(() => resolve(path.join(f.repo, 'node_modules')), refused(/host-owned/));
    assert.throws(() => resolve(path.join(f.repo, '.git', 'hooks')), refused(/host-owned/));
    assert.throws(() => resolve(path.join(f.base, 'state', 'x'), [path.join(f.base, 'state')]), refused(/host-owned/));
    fs.symlinkSync(path.join(f.home, '.ssh'), path.join(f.base, 'link'));
    fs.mkdirSync(path.join(f.home, '.ssh'));
    assert.throws(() => resolve(path.join(f.base, 'link', 'x')), refused(/host-owned/));
    assert.throws(() => resolveExecutorSandbox({ allow_write: ['relative'] }, { home: f.home }), refused(/must be absolute/));
  } finally { fs.rmSync(f.base, { recursive: true, force: true }); }
});

const LAYERS = ['claude', 'codex', 'verifier'];
const COREPACK = '~/.cache/node/corepack';
const NPX = '~/.npm/_npx';

function mkdirs(home, ...entries) {
  for (const entry of entries) fs.mkdirSync(path.join(home, entry), { recursive: true });
}

function touch(home, entry) {
  fs.mkdirSync(path.dirname(path.join(home, entry)), { recursive: true });
  fs.writeFileSync(path.join(home, entry), 'x');
}

function grantFixture() {
  const f = fixture();
  mkdirs(f.home, '.cache/node/corepack', '.cache/pnpm', '.npm/_npx', '.npm/_cacache', 'Library/Caches/tool');
  const warnings = [];
  const resolve = (grants, extra = {}) => resolveSandboxGrant({ sandbox_grants: grants },
    { repo: 'owner/repo', layer: 'claude', platform: 'darwin', home: f.home, worktree: f.worktree,
      warn: (message) => warnings.push(message), ...extra });
  const reads = (entries, extra) => resolve({ 'owner/repo': { cache_read: [].concat(entries) } }, extra);
  return { ...f, warnings, resolve, reads, at: (entry) => path.join(f.home, entry) };
}

function withGrantFixture(body) {
  const f = grantFixture();
  try { body(f); } finally { fs.rmSync(f.base, { recursive: true, force: true }); }
}

const ALL = { cache_read: [COREPACK], loopback: true, unix_sockets: true };

test('grant: a slug in another case resolves to a frozen grant on every macOS layer', () => withGrantFixture((f) => {
  for (const layer of LAYERS) {
    const grant = f.resolve({ 'Owner/Repo': ALL }, { layer, repo: 'OWNER/repo' });
    assert.deepEqual(grant, { repo: 'owner/repo', cacheRead: [f.at('.cache/node/corepack')],
      cacheEnv: { COREPACK_HOME: f.at('.cache/node/corepack') }, loopback: true, unixSockets: true }, layer);
    for (const value of [grant, grant.cacheRead, grant.cacheEnv]) assert.ok(Object.isFrozen(value), layer);
  }
  assert.deepEqual(f.warnings, []);
}));

test('grant: a loaded project config is accepted as it is', () => withGrantFixture((f) => {
  mkdirs(f.repo, '.planning');
  fs.writeFileSync(path.join(f.repo, '.planning', 'config.json'),
    JSON.stringify({ delivery_pipeline: { sandbox_grants: { 'Owner/Repo': ALL } } }));
  const loaded = loadConfig(f.repo, { env: {} });
  for (const config of [loaded, loaded.config]) {
    const grant = resolveSandboxGrant(config, { repo: 'owner/repo', layer: 'codex', platform: 'darwin', home: f.home });
    assert.deepEqual(grant.cacheRead, [f.at('.cache/node/corepack')]);
  }
}));

test('grant: no entry, no repository, no key, a read-only launch or nothing granted resolves to null', () => withGrantFixture((f) => {
  assert.equal(f.resolve(undefined), null);
  assert.equal(f.resolve({ 'owner/other': ALL }), null);
  for (const repo of [null, undefined, '']) assert.equal(f.resolve({ 'owner/repo': ALL }, { repo }), null);
  assert.equal(resolveSandboxGrant(undefined, { repo: 'owner/repo', layer: 'claude' }), null);
  for (const layer of LAYERS) {
    for (const platform of ['darwin', 'linux']) {
      assert.equal(f.resolve({ 'owner/repo': ALL }, { layer, platform, readOnly: true }), null);
      assert.equal(f.resolve({ 'owner/repo': {} }, { layer, platform }), null);
      assert.equal(f.resolve({ 'owner/repo': { cache_read: [], loopback: false, unix_sockets: false } }, { layer, platform }), null);
    }
  }
  assert.deepEqual(f.warnings, []);
}));

test('grant: a default key, an unknown field and a wrong type are dropped with a warning and refuse nothing', () => withGrantFixture((f) => {
  for (const grants of [{ default: ALL }, { 'owner/repo': { ...ALL, domains: [] } }, { 'owner/repo': { loopback: 'true' } },
    { 'owner/repo': { unix_sockets: 1 } }, { 'owner/repo': { cache_read: COREPACK } }, { 'owner/repo': { cache_read: [''] } },
    { 'owner/repo': [] }, 'owner/repo']) {
    const before = f.warnings.length;
    assert.equal(f.resolve(grants), null, JSON.stringify(grants));
    assert.equal(f.warnings.length, before + 1, JSON.stringify(grants));
    assert.ok(f.warnings[before].includes('sandbox_grants'), f.warnings[before]);
  }
}));

test('grant: a slug named by two keys differing only by case is refused', () => withGrantFixture((f) => {
  const grants = { 'owner/repo': { loopback: true }, 'Owner/Repo': { loopback: true } };
  for (const layer of LAYERS) {
    for (const platform of ['darwin', 'linux']) {
      assert.throws(() => f.resolve(grants, { layer, platform }), refused(/owner\/repo.*more than once/));
    }
  }
  assert.equal(f.resolve(grants, { repo: 'owner/other' }), null);
}));

test('grant: a missing or unknown layer is refused', () => withGrantFixture((f) => {
  for (const layer of [undefined, null, '', 'host', 'Claude']) {
    assert.throws(() => f.resolve({ 'owner/repo': ALL }, { layer }), refused(/layer/), String(layer));
  }
}));

test('grant: a field that is not named stays closed', () => withGrantFixture((f) => {
  const cacheOnly = f.reads(COREPACK);
  assert.deepEqual([cacheOnly.loopback, cacheOnly.unixSockets], [false, false]);
  const loopbackOnly = f.resolve({ 'owner/repo': { loopback: true } });
  assert.deepEqual(loopbackOnly, { repo: 'owner/repo', cacheRead: [], cacheEnv: {}, loopback: true, unixSockets: false });
  const socketsOnly = f.resolve({ 'owner/repo': { unix_sockets: true } });
  assert.deepEqual(socketsOnly, { repo: 'owner/repo', cacheRead: [], cacheEnv: {}, loopback: false, unixSockets: true });
}));

test('grant: the cache environment table sets exactly its two variables', () => withGrantFixture((f) => {
  mkdirs(f.home, '.cache/node/corepack/v1', '.npm/_npx/abc');
  assert.deepEqual(CACHE_ENV_NAMES, ['COREPACK_HOME', 'npm_config_cache']);
  assert.deepEqual(f.reads(COREPACK).cacheEnv, { COREPACK_HOME: f.at('.cache/node/corepack') });
  assert.deepEqual(f.reads(`${COREPACK}/v1`).cacheEnv, { COREPACK_HOME: f.at('.cache/node/corepack') });
  for (const entry of [NPX, `${NPX}/abc`, '~/.npm/_cacache']) {
    assert.deepEqual(f.reads(entry).cacheEnv, { npm_config_cache: f.at('.npm') }, entry);
  }
  for (const entry of ['~/.cache/pnpm', '~/.cache/node', '~/Library/Caches/tool']) assert.deepEqual(f.reads(entry).cacheEnv, {}, entry);
  const both = f.reads([COREPACK, NPX, COREPACK]);
  assert.deepEqual(both.cacheEnv, { COREPACK_HOME: f.at('.cache/node/corepack'), npm_config_cache: f.at('.npm') });
  assert.deepEqual(both.cacheRead, [f.at('.cache/node/corepack'), f.at('.npm/_npx')]);
}));

test('grant: home, whole cache roots and unsafe spellings are refused with the entry and the reason', () => withGrantFixture((f) => {
  touch(f.home, '.cache/file');
  mkdirs(f.base, 'outside');
  fs.symlinkSync(path.join(f.base, 'outside'), f.at('.cache/leaves'));
  fs.symlinkSync(f.home, f.at('.cache/back-home'));
  const cases = [['~/', /home directory/], [f.home, /home directory/], [f.base, /home directory/], ['/', /home directory/],
    ['~/.cache/back-home', /home directory/], ['~/.cache', /whole tool cache root/], ['~/Library/Caches', /whole tool cache root/],
    ['~/.npm', /whole tool cache root/], ['~/.cache/leaves', /not below a tool cache root/], ['~/Library', /whole tool cache root/],
    [path.join(f.base, 'outside'), /not below a tool cache root/], ['~/.cache/missing', /existing directory/],
    ['~/.cache/file', /not a directory/], ['~/.cache/*', /glob/], ['~/.cache/pnpm/../node', /\.\./], ['.cache/pnpm', /absolute/]];
  for (const [entry, reason] of cases) {
    assert.throws(() => f.reads(entry), refused(reason), entry);
    assert.throws(() => f.reads(entry), (error) => error.message.includes(`"${entry}"`), entry);
  }
}));

test('grant: the worktree and protected paths are refused', () => withGrantFixture((f) => {
  mkdirs(f.home, '.cache/host-state/x', '.cache/wt');
  assert.throws(() => f.reads('~/.cache/host-state/x', { protectedPaths: [f.at('.cache/host-state')] }), refused(/host-owned/));
  assert.throws(() => f.reads('~/.cache/host-state', { protectedPaths: [f.at('.cache/host-state/x')] }), refused(/host-owned/));
  assert.throws(() => f.reads('~/.cache/wt', { worktree: f.at('.cache/wt') }), refused(/host-owned or ticket/));
  assert.throws(() => f.reads('~/.cache/host-state', { protectedPaths: [f.at('.cache/HOST-STATE')] }), refused(/host-owned/));
}));

test('grant: credential names at or above the entry are refused and named', () => withGrantFixture((f) => {
  const names = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', 'gcloud', 'gh', '.netrc', '.npmrc', '.yarnrc.yml',
    '.git-credentials', 'auth.json', 'credentials', 'credentials.toml', 'credentials.json'];
  for (const name of names) {
    mkdirs(f.home, `.cache/c/${name}/tool`);
    for (const entry of [`~/.cache/c/${name}`, `~/.cache/c/${name}/tool`]) {
      assert.throws(() => f.reads(entry), (error) => refused(/credential/)(error)
        && error.message.includes(`"${entry}"`) && error.message.endsWith(`~/.cache/c/${name}`), entry);
    }
  }
  mkdirs(f.home, '.cache/x/.AWS');
  assert.throws(() => f.reads('~/.cache/x/.AWS'), refused(/~\/\.cache\/x\/\.AWS$/));
  mkdirs(f.home, '.cache/gh/tool');
  assert.throws(() => f.reads('~/.cache/gh/tool'), refused(/~\/\.cache\/gh$/));
  fs.symlinkSync(f.at('.cache/gh/tool'), f.at('.cache/innocent'));
  assert.throws(() => f.reads('~/.cache/innocent'), refused(/~\/\.cache\/gh$/));
  touch(f.home, '.cache/tool/auth.json');
  assert.throws(() => f.reads('~/.cache/tool/auth.json'), refused(/credential.*~\/\.cache\/tool\/auth\.json$/));
  mkdirs(f.home, '.ssh');
  touch(f.home, '.netrc');
  for (const entry of ['~/.ssh', '~/.netrc']) assert.throws(() => f.reads(entry), refused(/credential/), entry);
}));

test('grant: a cache root moved off the home directory is still judged by name', () => withGrantFixture((f) => {
  mkdirs(f.base, 'disk/gh/tool', 'disk/plain');
  fs.rmSync(f.at('.cache'), { recursive: true });
  fs.symlinkSync(path.join(f.base, 'disk'), f.at('.cache'));
  assert.deepEqual(f.reads('~/.cache/plain').cacheRead, [path.join(f.base, 'disk/plain')]);
  assert.throws(() => f.reads('~/.cache/gh/tool'), refused(/credential/));
}));

test('grant: a cache root linked to the filesystem root opens nothing', () => withGrantFixture((f) => {
  fs.rmSync(f.at('.cache'), { recursive: true });
  fs.symlinkSync(path.parse(f.base).root, f.at('.cache'));
  assert.throws(() => f.reads(path.join(f.base, 'repo')), refused(/not below a tool cache root/));
  fs.rmSync(f.at('.npm'), { recursive: true });
  fs.symlinkSync(f.home, f.at('.npm'));
  assert.deepEqual(f.reads('~/Library/Caches/tool').cacheEnv, {});
}));

test('grant: what an accepted cache directory contains is not judged', () => withGrantFixture((f) => {
  const npx = '.npm/_npx/0a1b2c';
  touch(f.home, `${npx}/node_modules/pkg/.npmrc`);
  touch(f.home, `${npx}/auth.json`);
  touch(f.home, `${npx}/node_modules/pkg/credentials/index.js`);
  touch(f.home, `${npx}/node_modules/gh/bin/gh`);
  mkdirs(f.home, `${npx}/node_modules/.bin`);
  fs.symlinkSync('../gh/bin/gh', f.at(`${npx}/node_modules/.bin/gh`));
  touch(f.home, '.npm/_cacache/content-v2/sha512/ab/cd/ef');
  touch(f.home, '.cache/node/corepack/v1/pnpm/10.1.0/node_modules/pkg/credentials.json');
  for (const entry of ['~/.npm/_npx', `~/${npx}`, '~/.npm/_cacache', COREPACK, `${COREPACK}/v1/pnpm/10.1.0`]) {
    assert.deepEqual(f.reads(entry).cacheRead, [f.at(entry.slice(2))], entry);
  }
}));

test('grant: an entry later re-pointed at a refused location refuses', () => withGrantFixture((f) => {
  mkdirs(f.home, '.cache/real', '.ssh');
  fs.symlinkSync(f.at('.cache/real'), f.at('.cache/moving'));
  assert.deepEqual(f.reads('~/.cache/moving').cacheRead, [f.at('.cache/real')]);
  fs.unlinkSync(f.at('.cache/moving'));
  fs.symlinkSync(f.at('.ssh'), f.at('.cache/moving'));
  assert.throws(() => f.reads('~/.cache/moving'), refused(/credential/));
}));

const FIELDS = [['cache_read'], ['loopback'], ['unix_sockets'], ['cache_read', 'loopback', 'unix_sockets']];
const only = (fields) => Object.fromEntries(fields.map((field) => [field, ALL[field]]));

test('grant: on Linux the executor layers get nothing and warn once, naming the layer and the reason', () => withGrantFixture((f) => {
  for (const layer of ['claude', 'codex']) {
    for (const fields of FIELDS) {
      const before = f.warnings.length;
      assert.equal(f.resolve({ 'owner/repo': only(fields) }, { layer, platform: 'linux' }), null);
      assert.equal(f.warnings.length, before + 1, `${layer} ${fields}`);
      const warning = f.warnings[before];
      for (const text of [`layer ${layer}`, ...fields, 'no CI fixture', 'Linux has no socket grant']) {
        assert.ok(warning.includes(text), `${text}: ${warning}`);
      }
    }
  }
  const before = f.warnings.length;
  assert.equal(f.resolve({ 'owner/repo': { cache_read: ['~/.ssh'] } }, { platform: 'linux' }), null);
  assert.equal(f.warnings.length, before + 1);
}));

test('grant: on Linux the verifier keeps cache reads and loopback but no sockets', () => withGrantFixture((f) => {
  const resolve = (fields) => f.resolve({ 'owner/repo': only(fields) }, { layer: 'verifier', platform: 'linux' });
  assert.deepEqual(resolve(['cache_read']).cacheRead, [f.at('.cache/node/corepack')]);
  assert.equal(resolve(['loopback']).loopback, true);
  assert.deepEqual(f.warnings, []);
  assert.equal(resolve(['unix_sockets']), null);
  assert.equal(f.warnings.length, 1);
  const grant = resolve(['cache_read', 'loopback', 'unix_sockets']);
  assert.deepEqual([grant.cacheRead, grant.loopback, grant.unixSockets], [[f.at('.cache/node/corepack')], true, false]);
  assert.deepEqual(grant.cacheEnv, { COREPACK_HOME: f.at('.cache/node/corepack') });
  assert.equal(f.warnings.length, 2);
  for (const warning of f.warnings) assert.ok(/layer verifier.*unix_sockets.*Linux has no socket grant/.test(warning), warning);
  assert.throws(() => f.reads('~/.cache', { layer: 'verifier', platform: 'linux' }), refused(/whole tool cache root/));
}));

test('grant: the default warning is one stderr line', () => withGrantFixture((f) => {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    resolveSandboxGrant({ sandbox_grants: { 'owner/repo': ALL } }, { repo: 'owner/repo', layer: 'codex', platform: 'linux', home: f.home });
  } finally { process.stderr.write = write; }
  assert.equal(lines.length, 1);
  assert.ok(/^[^\n]*layer codex[^\n]*\n$/.test(lines[0]), lines[0]);
}));

test('slug: a ticket repo is returned as it is; otherwise the worktree GitHub origin names it', () => withGrantFixture((f) => {
  const origin = (...args) => execFileSync('git', ['-C', f.worktree, 'remote', ...args], { stdio: 'ignore' });
  assert.equal(ticketRepoSlug({ repo: 'Acme/Widgets' }, f.worktree), 'Acme/Widgets');
  assert.equal(ticketRepoSlug({}, f.worktree), null);
  assert.equal(f.resolve({ 'owner/repo': ALL }, { repo: ticketRepoSlug({}, f.worktree) }), null);
  origin('add', 'origin', 'https://github.com/Owner/Repo.git');
  for (const ticket of [{}, { repo: null }, undefined]) assert.equal(ticketRepoSlug(ticket, f.worktree), 'owner/repo');
  assert.equal(f.resolve({ 'owner/repo': ALL }, { repo: ticketRepoSlug({}, f.worktree) }).repo, 'owner/repo');
  origin('set-url', 'origin', 'https://gitlab.com/owner/repo.git');
  assert.equal(ticketRepoSlug({}, f.worktree), null);
  assert.equal(ticketRepoSlug({}, path.join(f.base, 'missing')), null);
  assert.equal(ticketRepoSlug({}, undefined), null);
  assert.equal(ticketRepoSlug({ repo: 7 }, f.worktree), null);
}));

done();
