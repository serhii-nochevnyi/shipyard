'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function unavailable(message) {
  const error = new Error('verification environment: ' + message);
  error.code = 'VERIFICATION_ENVIRONMENT_UNAVAILABLE';
  throw error;
}

function readRegularJson(file, maximum) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > maximum) throw new Error('expected a bounded regular JSON file');
    const bytes = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fs.fstatSync(fd);
    if (length > maximum || length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw new Error('JSON file changed during preparation');
    return JSON.parse(bytes.subarray(0, length).toString('utf8'));
  } finally { fs.closeSync(fd); }
}

function preparePackageManager(spec, sourceEnv, roots) {
  const name = path.basename(spec.executable).replace(/\.(?:c?js|mjs)$/, '');
  const explicit = name === 'corepack' && spec.argv[0] === 'pnpm';
  if (name !== 'pnpm' && !explicit) return null;
  const boundary = roots.find(root => spec.cwd === root || spec.cwd.startsWith(root + path.sep));
  let directory = spec.cwd, manifest;
  while (directory && boundary) {
    const file = path.join(directory, 'package.json');
    if (fs.existsSync(file)) {
      try {
        manifest = readRegularJson(file, 1024 * 1024);
      } catch (error) { unavailable('cannot read packageManager from package.json: ' + error.message); }
      if (manifest.packageManager) break;
    }
    if (directory === boundary) break;
    directory = path.dirname(directory);
  }
  if (!manifest?.packageManager) return null;
  const pin = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+(sha(?:224|256|384|512)\.[a-fA-F0-9]+))?$/.exec(manifest.packageManager);
  if (!pin) unavailable('pnpm verification requires an exact pnpm@version packageManager pin');
  const env = { COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_DEFAULT_TO_LATEST: '0', COREPACK_ENABLE_AUTO_PIN: '0', COREPACK_ENV_FILE: '0',
    pnpm_config_pm_on_fail: 'ignore', pnpm_config_update_notifier: 'false',
    npm_config_manage_package_manager_versions: 'false', npm_config_package_manager_strict_version: 'true',
    npm_config_update_notifier: 'false' };
  const readOnly = [];
  if (explicit || spec.executable.split(path.sep).includes('corepack')) {
    const home = sourceEnv.COREPACK_HOME || path.join(sourceEnv.XDG_CACHE_HOME
      || path.join(sourceEnv.HOME || os.homedir(), '.cache'), 'node', 'corepack');
    const selected = path.resolve(home, 'v1', 'pnpm', pin[1]);
    try {
      if (fs.realpathSync(selected) !== selected || !fs.statSync(selected).isDirectory()) throw new Error('unsafe cache directory');
      const metadata = readRegularJson(path.join(selected, '.corepack'), 64 * 1024);
      if (metadata.locator?.name !== 'pnpm' || metadata.locator?.reference !== pin[1]
          || (pin[2] && metadata.hash !== pin[2].toLowerCase())) throw new Error('cached pnpm identity differs from packageManager');
    } catch (error) { unavailable('pinned pnpm ' + pin[1] + ' is not prepared in the host Corepack cache: ' + error.message); }
    env.COREPACK_HOME = path.resolve(home);
    readOnly.push(selected);
  }
  return { version: pin[1], env, readOnly, probeArgv: [...(explicit ? ['pnpm'] : []), '--version'] };
}

module.exports = { preparePackageManager };
