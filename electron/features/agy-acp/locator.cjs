const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { SHIM_MARKER } = require('../../shared/agentrix-shims.cjs');
const { agentEnvironment } = require('../agent-projection/env.cjs');
const { workerManifest } = require('../cli-adapters/workers.cjs');

const run = promisify(execFile);
const UPDATE_KEY = 'AGY_CLI_DISABLE_AUTO_UPDATE';
const { minVersion } = workerManifest('agy').install;
const versionOf = stdout => stdout?.match(/\b\d+\.\d+\.\d+\b/)?.[0] || null;
const older = version => {
  if (!version) return false;
  const actual = version.split('.').map(Number), minimum = minVersion.split('.').map(Number);
  return actual.every(Number.isSafeInteger) && (actual[0] - minimum[0] || actual[1] - minimum[1] || actual[2] - minimum[2]) < 0;
};
// No host variable that redirects agy's login or billing (agent-projection), and no self-update.
const cliEnvironment = (env, own = {}) => agentEnvironment(env, { [UPDATE_KEY]: 'true', ...own });

function locateAgy(env = process.env) {
  const windows = process.platform === 'win32';
  const name = windows ? 'agy.exe' : 'agy';
  const value = key => Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1];
  const folders = (value('PATH') || '').split(path.delimiter).filter(Boolean);
  if (windows && value('LOCALAPPDATA')) folders.push(path.join(value('LOCALAPPDATA'), 'agy', 'bin'));
  if (!windows) folders.push(path.join(value('HOME') || os.homedir(), '.local', 'bin'));
  for (const folder of folders) {
    const directory = path.resolve(folder.replace(/^"(.*)"$/, '$1'));
    if (fs.existsSync(path.join(directory, SHIM_MARKER))) continue;
    const file = path.join(directory, name);
    try {
      const real = fs.realpathSync.native(file);
      if (fs.existsSync(path.join(path.dirname(real), SHIM_MARKER)) || !fs.statSync(real).isFile()) continue;
      fs.accessSync(real, windows ? fs.constants.F_OK : fs.constants.X_OK);
      return file;
    } catch {}
  }
  return null;
}

const MAX_VERSION_CACHE = 32;

function fileVersionKey(file, files = fs) {
  try {
    const real = files.realpathSync?.native ? files.realpathSync.native(file) : files.realpathSync(file);
    const stat = files.statSync(real);
    return `${real}\0${stat.size}\0${stat.mtimeMs}`;
  } catch { return null; }
}

function createVersionCache(max = MAX_VERSION_CACHE) {
  const entries = new Map();
  return {
    get(key) { return key ? entries.get(key) ?? null : null; },
    set(key, version) {
      if (!key || !version) return;
      entries.delete(key);
      if (entries.size >= max) entries.delete(entries.keys().next().value);
      entries.set(key, version);
    },
  };
}

const sharedVersionCache = createVersionCache();

function createAgyInspector({ locate = locateAgy, files = fs, probe = run, cache = createVersionCache() } = {}) {
  return async function inspect(env = process.env) {
    const file = locate(env);
    if (!file) return { installed: false, version: null, file, reason: 'not_found' };
    const key = fileVersionKey(file, files);
    const cached = cache.get(key);
    if (cached) return { installed: true, version: cached, file, reason: older(cached) ? 'too_old' : null };
    // Named run so the launch-site guard keeps seeing this call; tests pass their own through `probe`.
    const run = probe;
    const { stdout } = await run(file, ['--version'], { env: cliEnvironment(env), windowsHide: true, timeout: 10000, maxBuffer: 65536 }).catch(() => ({}));
    const version = versionOf(stdout);
    cache.set(key, version);
    const reason = !version ? 'unreadable' : older(version) ? 'too_old' : null;
    return { installed: true, version, file, reason };
  };
}

const inspectAgy = createAgyInspector({ cache: sharedVersionCache });

async function supportedExecutable(env, inspect = inspectAgy) {
  const { file, version } = await inspect(env);
  if (older(version)) {
    const code = 'agy_cli_outdated';
    throw Object.assign(new Error(`Antigravity CLI ${version} requires an upgrade to ${minVersion} or later.`), { code });
  }
  return file;
}

module.exports = {
  cliEnvironment, createAgyInspector, createVersionCache, fileVersionKey, inspectAgy, locateAgy,
  sharedVersionCache, supportedExecutable, versionOf, older, minVersion,
};
