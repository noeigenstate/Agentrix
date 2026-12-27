const { execFile, execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ATTACH_TIMEOUT_MS = 5000, HELPER_TIMEOUT_MS = 10_000;
// The owner who quits waits for the list no longer than this.
const LIST_TIMEOUT_MS = 3000;
// Starting an installer waits for the virus scanner to read it.
const START_TIMEOUT_MS = 60_000;
const PROGRAM_REFUSED = 2;
// The codes Node's own spawn gives these Windows errors: the updater asks for administrator rights on EACCES and UNKNOWN.
const START_ERRORS = { 2: 'ENOENT', 3: 'ENOENT', 5: 'EPERM', 8: 'ENOMEM', 32: 'EBUSY', 33: 'EBUSY', 123: 'ENOENT', 193: 'EFTYPE', 267: 'ENOENT', 740: 'EACCES' };

const cliInstalls = () => require('../features/cli-adapters/registry.cjs').adapters().map(({ manifest: { command, install } }) =>
  ({ command, npm: install.npm, selfArgs: install.update?.selfArgs }));

// Whether a command line installs or updates one of the CLIs, through npm or by the CLI's own updater.
function installsCli(line, installs) {
  const npm = /\bnpm(?:\.cmd|-cli\.js)?"?\s+(?:install|i|add|update)\s/i.test(line);
  return installs.some(({ command, npm: name, selfArgs }) => (npm && !!name && line.includes(name))
    || (!!selfArgs && new RegExp(String.raw`(?:^|[\\/"\s])${command}(?:\.exe|\.cmd)?"?\s+${selfArgs.join(String.raw`\s+`)}(?:["\s]|$)`, 'i').test(line)));
}

// On Windows the main process joins a job that ends every process it started, and all of theirs, the moment it is gone.
// What must outlive the app starts outside the job. Without a job (another system, or a failed attach) everything opens as before.
function createProcessJob({ integrationDir, shell, platform = process.platform, log = message => console.error(message),
  runSync = execFileSync, runHelper = execFile, start = spawn, exists = fs.existsSync, installs = cliInstalls }) {
  const helper = path.join(integrationDir, 'process-job.exe');
  let job = null;
  const failed = (what, error) => log(`Process job: ${what}: ${String(error.stderr || error.message).trim()}`);
  const ask = (args, options = {}) => new Promise((resolve, reject) => {
    const settings = { windowsHide: true, encoding: 'utf8', timeout: HELPER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, ...options };
    runHelper(helper, args, settings, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr })); else resolve(stdout);
    });
  });

  // Synchronous: a process started before the job would stay outside it.
  function attach() {
    if (platform !== 'win32' || job) return !!job;
    try {
      const handle = runSync(helper, ['attach'], { windowsHide: true, encoding: 'utf8', timeout: ATTACH_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
      if (!/^[1-9]\d*$/.test(handle)) throw new Error('the helper gave no job handle');
      job = handle;
    } catch (error) { failed('not attached, processes may outlive the app', error); }
    return !!job;
  }

  // Opens a web address or a full path with the system's program for it.
  async function openOutside(target) {
    const web = /^https?:\/\//i.test(target);
    if (!web && !(platform === 'win32' ? path.win32 : path.posix).isAbsolute(target)) throw new TypeError('Only a web address or a full path can be opened.');
    // Explorer reports a missing file in a window of its own; the shell call reports it here.
    if (job && (web || exists(target))) {
      try { await ask(['open', target]); return; } catch (error) { failed('not opened through Explorer', error); }
    }
    if (web) { await shell.openExternal(target); return; }
    const refused = await shell.openPath(target);
    if (refused) throw new Error(refused);
  }

  // Takes electron-updater's spawnLog arguments, resolves once the program runs and rejects with the code spawn would give.
  // Without Explorer it rejects: an installer started inside the job would be ended with the app it replaces.
  async function startOutside(file, args = [], env = undefined) {
    if (!job) {
      return new Promise((resolve, reject) => {
        const child = start(file, args, { stdio: 'ignore', env, detached: true });
        child.once('error', reject);
        child.unref();
        if (child.pid !== undefined) resolve(true);
      });
    }
    try { await ask(['start', file, ...args], { timeout: START_TIMEOUT_MS, env }); return true; } catch (error) {
      if (error.code !== PROGRAM_REFUSED) {
        failed('installer not started', error);
        throw new Error(`Could not start ${file} outside the app.`, { cause: error });
      }
      const code = START_ERRORS[error.stderr.trim()] ?? 'UNKNOWN';
      throw Object.assign(new Error(`spawn ${file} ${code}`), { code, syscall: `spawn ${file}`, path: file, windowsError: Number(error.stderr) });
    }
  }

  // The processes that end with the app, itself left out: { pid, startedAt (ms), name, hasWindow, installing }.
  // A process Windows does not let us read has a null startedAt and an empty name.
  async function list() {
    if (!job) return [];
    try {
      const known = installs();
      return JSON.parse(await ask(['list', job], { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) })).map(({ commandLine, ...info }) => ({ ...info, installing: installsCli(commandLine, known) }));
    } catch (error) { failed('processes not listed', error); return []; }
  }

  return { attach, openOutside, startOutside, list, helper: platform === 'win32' && exists(helper) ? helper : null };
}

module.exports = { createProcessJob, installsCli };
