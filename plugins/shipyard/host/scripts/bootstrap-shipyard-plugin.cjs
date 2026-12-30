#!/usr/bin/env node
'use strict';

// @contract: Run from the installed Codex package's host/scripts directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { ensure } = require('./ensure-gsd-plugin.cjs');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// @invariant: Exceeds any live lock holder: the hook allows 600 s, and an unwrapped run's child limits sum below this.
const STALE_LOCK_MS = 3600000;

function isolatedEnvironment(runtime, env, home) {
  for (const key of runtime === 'codex' ? ['CODEX_HOME'] : ['CLAUDE_HOME', 'CLAUDE_CONFIG_DIR'])
    if (env[key] !== undefined && (!env[key] || !path.isAbsolute(env[key]))) throw new Error(`isolation refusal: absolute ${key} required`);
  const defaultHome = path.join(env.HOME || os.homedir(), `.${runtime}`);
  if (!Object.hasOwn(env, 'SHIPYARD_ISOLATION_ROOT') && !env.SHIPYARD_DOGFOOD_ROOT
    && env.SHIPYARD_INSTALL_KIND !== 'dogfood' && path.resolve(home) === path.resolve(defaultHome)) return env;
  const envelope = env.SHIPYARD_ISOLATION_ROOT ?? (runtime === 'codex' ? home : '');
  const result = spawnSync('bash', [path.join(__dirname, 'ensure-gsd-core.sh'), '--isolation-env', runtime, envelope],
    { env, encoding: 'utf8', timeout: 15000 });
  if (result.error || result.status !== 0) throw new Error(result.stderr || `isolation refusal: ${result.error?.message}`);
  return { ...env, ...JSON.parse(result.stdout).environment };
}
function prepareDirectories(env) {
  if (!env.SHIPYARD_ISOLATION_ROOT) return;
  for (const key of ['HOME', 'TMPDIR', 'npm_config_cache', 'npm_config_prefix'])
    fs.mkdirSync(env[key], { recursive: true, mode: 0o700 });
}
function installedFilesMatch(home, nativeSkills, manifest) {
  if (!manifest?.agent_digests || !manifest.skill_digests || !manifest.bundle_digests) return false;
  const groups = [[path.join(home, 'agents'), manifest.agent_digests],
    [path.join(home, 'shipyard'), manifest.bundle_digests],
    [nativeSkills, Object.fromEntries(Object.entries(manifest.skill_digests).map(([name, value]) => [`${name}/SKILL.md`, value]))]];
  try {
    return groups.every(([root, files]) => Object.entries(files).every(([file, expected]) => {
      const target = path.resolve(root, file);
      return target.startsWith(root + path.sep) && !fs.lstatSync(target).isSymbolicLink()
        && hash(fs.readFileSync(target)) === expected;
    }));
  } catch { return false; }
}

function migrationCandidates(skillsDir, previous) {
  const candidates = [];
  for (const name of previous?.skills || []) {
    if (!/^shipyard-[a-z-]+$/.test(name)) throw new Error('Unsafe previous skill ownership record');
    const dir = path.join(skillsDir, name);
    if (!fs.existsSync(dir)) continue;
    if (fs.lstatSync(dir).isSymbolicLink() || !fs.lstatSync(dir).isDirectory()) {
      throw new Error(`Refusing to migrate non-directory ${dir}`);
    }
    const files = fs.readdirSync(dir);
    if (files.length !== 1 || files[0] !== 'SKILL.md' || fs.lstatSync(path.join(dir, 'SKILL.md')).isSymbolicLink()
      || hash(fs.readFileSync(path.join(dir, 'SKILL.md'))) !== previous.skill_digests?.[name]) {
      throw new Error(`Local modifications in ${dir}; preserve/reconcile them before marketplace migration`);
    }
    candidates.push(dir);
  }
  return candidates;
}

function bootstrap({ packageRoot = path.resolve(__dirname, '../..'), projectDir = process.cwd() } = {}) {
  const selectedHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const pilotMarker = 'scripts/ci-fix-astra-pilot.json';
  let selectedManifest;
  let marked = false;
  try { fs.lstatSync(path.join(selectedHome, 'shipyard', pilotMarker)); marked = true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { selectedManifest = read(path.join(selectedHome, 'agents/.shipyard-manifest.json')); }
  catch (error) { if (!marked && error.code !== 'ENOENT') throw error; }
  if (marked || selectedManifest?.profile === 'ci-fix-astra-pilot'
      || selectedManifest?.bundle_files?.includes(pilotMarker)
      || Object.hasOwn(selectedManifest?.bundle_digests || {}, pilotMarker)) {
    throw new Error('Marketplace SessionStart cannot use the isolated Astra CI pilot. Start a fresh Codex session '
      + 'from the approved project with CODEX_HOME set to the pilot root, HOME to its .shipyard-home, and '
      + 'AGENTS_SKILLS_DIR to the direct installer skill directory. Verify the discovered shipyard-deliver skill.');
  }
  let env = isolatedEnvironment('codex', process.env, selectedHome);
  const home = path.resolve(env.CODEX_HOME || selectedHome);
  Object.assign(process.env, env);
  prepareDirectories(env);
  const metadata = read(path.join(packageRoot, 'package-build.json'));
  const stateDir = path.join(home, 'shipyard-plugin');
  const marker = path.join(stateDir, 'installed.json');
  const skillsDir = process.env.AGENTS_SKILLS_DIR || path.join(os.homedir(), '.agents/skills');
  const nativeSkills = path.join(home, 'shipyard-native-skills');
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = path.join(stateDir, 'install.lock');
  try { fs.mkdirSync(lock); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // @contract: A killed run never reaches finally, so its lock is reclaimed by age.
    if (Date.now() - fs.statSync(lock).mtimeMs <= STALE_LOCK_MS)
      throw new Error(`Shipyard setup already running (lock: ${lock}); retry after it completes`);
    fs.rmdirSync(lock);
    fs.mkdirSync(lock);
  }
  try {
    let previous;
    try { previous = read(path.join(home, 'agents/.shipyard-manifest.json')); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const candidates = migrationCandidates(skillsDir, previous);
    // @contract: An unowned skill collision stops migration.
    for (const name of metadata.skills) {
      const target = path.join(skillsDir, name);
      if (fs.existsSync(target) && !candidates.includes(target)) throw new Error(`Unowned duplicate: ${target}`);
    }
    const gsd = ensure('codex');
    env = isolatedEnvironment('codex', process.env, home);
    Object.assign(process.env, env);
    let current;
    try { current = read(marker); } catch {}
    if (current?.build === metadata.digest && current.gsd === gsd.version && candidates.length === 0
      && metadata.skills.every(s => fs.existsSync(path.join(nativeSkills, s, 'SKILL.md')))
      && installedFilesMatch(home, nativeSkills, previous)
      && fs.existsSync(path.join(home, 'shipyard/scripts/codex-runtime-host.cjs'))
      && fs.existsSync(path.join(home, 'gsd-core/bin/lib/runtime-artifact-conversion.cjs'))) return;

    const host = path.join(packageRoot, 'host');
    const capabilities = process.env.SHIPYARD_CODEX_CAPABILITIES_FILE || path.join(stateDir, 'capabilities.json');
    if (!process.env.SHIPYARD_CODEX_CAPABILITIES_FILE) {
      const { readCodexCliCapabilities } = require(path.join(host, 'scripts/gen-codex-shipyard.cjs'));
      const codexCapabilities = readCodexCliCapabilities();
      env = isolatedEnvironment('codex', process.env, home);
      Object.assign(process.env, env);
      fs.writeFileSync(capabilities, JSON.stringify(codexCapabilities, null, 2) + '\n');
    }
    const childEnv = { ...process.env, CODEX_HOME: home, AGENTS_SKILLS_DIR: nativeSkills,
      SHIPYARD_CODEX_MARKETPLACE: '1',
      SHIPYARD_PROJECT_DIR: projectDir, SHIPYARD_CODEX_CAPABILITIES_FILE: capabilities };
    // @contract: A matching GSD runtime needs no network reinstall per session.
    const versionFile = path.join(home, 'gsd-core/VERSION');
    const coreVersion = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : null;
    childEnv.GSD_CORE_VERSION = gsd.version;
    childEnv.SHIPYARD_GSD_AUTO_INSTALL = coreVersion === gsd.version
      && fs.existsSync(path.join(home, 'gsd-core/bin/lib/runtime-artifact-conversion.cjs')) ? '0' : '1';
    const result = spawnSync('bash', [path.join(host, 'scripts/install-shipyard-codex.sh')],
      { env: childEnv, stdio: 'inherit', timeout: 600000 });
    env = isolatedEnvironment('codex', process.env, home);
    Object.assign(process.env, env);
    if (result.error || result.status !== 0) throw new Error(`Shipyard host setup failed: ${result.error?.message || result.status}`);

    // @contract: Back up exact owned originals outside skill discovery after host setup.
    const backup = fs.mkdtempSync(path.join(stateDir, 'previous-skills-'));
    const moved = [];
    try {
      for (const source of candidates) {
        const destination = path.join(backup, path.basename(source));
        fs.renameSync(source, destination);
        moved.push([source, destination]);
      }
    } catch (error) {
      for (const [source, destination] of moved.reverse()) fs.renameSync(destination, source);
      throw error;
    }
    fs.writeFileSync(marker, JSON.stringify({ build: metadata.digest, gsd: gsd.version, backup }, null, 2) + '\n');
    console.log('✓ Shipyard marketplace host ready. Start a new Codex session to load registered agents.');
  } finally {
    isolatedEnvironment('codex', process.env, home);
    fs.rmdirSync(lock);
  }
}
module.exports = { bootstrap, migrationCandidates, installedFilesMatch };
if (require.main === module) {
  try { bootstrap(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
