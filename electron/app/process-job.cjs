const { execFile, execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ATTACH_TIMEOUT_MS = 5000, HELPER_TIMEOUT_MS = 10_000;
// The owner who quits waits for the list no longer than this.
const LIST_TIMEOUT_MS = 3000;
// Starting an installer waits for the virus scanner to read it.
const START_TIMEOUT_MS = 60_000;
const PROGRAM_REFUSED = 2;
// The codes Node's own spawn gives these Windows errors. A virus scanner (225, 226) and a policy (1260), which Node calls UNKNOWN, refuse the program
// whatever its rights are.
const START_ERRORS = { 2: 'ENOENT', 3: 'ENOENT', 5: 'EPERM', 8: 'ENOMEM', 32: 'EBUSY', 33: 'EBUSY', 123: 'ENOENT', 193: 'EFTYPE', 225: 'EPERM', 226: 'EPERM',
  267: 'ENOENT', 740: 'EACCES', 1260: 'EPERM' };

// The watcher that installs an update once the app is gone. It says within 50 seconds whether it is ready, and an install is given up after 60 (auto-install.cjs).
const WATCHER_TIMEOUT_MS = 55_000, ANOTHER_WATCHER = 3, GO_ON = 'go\n';
const APP_GUID = '4c36fd9b-6339-55d3-a15f-1fe727e80e08';
const INSTALLER_ARGS = ['--updated', '/S', '--force-run'];
// What an install writes, in times of the installer's own size: the app is about 3.5 times as large once unpacked. That goes to the temp folder, beside the
// packed copy, and from there to the install folder. The reserve is for Windows and the programs that run meanwhile.
const TEMP_TIMES = 5, INSTALL_TIMES = 4, RESERVE_BYTES = 256 * 1024 * 1024;

const cliInstalls = () => require('../features/cli-adapters/registry.cjs').adapters().map(({ manifest: { command, install } }) =>
  ({ command, npm: install.npm, selfArgs: install.update?.selfArgs }));

// Whether a command line installs or updates one of the CLIs, through npm or by the CLI's own updater.
function installsCli(line, installs) {
  const npm = /\bnpm(?:\.cmd|-cli\.js)?"?\s+(?:install|i|add|update)\s/i.test(line);
  return installs.some(({ command, npm: name, selfArgs }) => (npm && !!name && line.includes(name))
    || (!!selfArgs && new RegExp(String.raw`(?:^|[\\/"\s])${command}(?:\.exe|\.cmd)?"?\s+${selfArgs.join(String.raw`\s+`)}(?:["\s]|$)`, 'i').test(line)));
}

async function assertRoom(installer, temp, installFolder, statfs) {
  const { size } = await fs.promises.stat(installer), needs = new Map();
  for (const [folder, times] of [[temp, TEMP_TIMES], [installFolder, INSTALL_TIMES]]) {
    const { dev } = await fs.promises.stat(folder), need = needs.get(dev) ?? { folder, bytes: RESERVE_BYTES };
    need.bytes += times * size;
    needs.set(dev, need);
  }
  for (const { folder, bytes } of needs.values()) {
    const { bavail, bsize } = await statfs(folder);
    if (bavail * bsize < bytes) throw Object.assign(new Error(`The update needs ${bytes} bytes on the disk of ${folder}.`), { code: 'ENOSPC' });
  }
}

// The watcher runs from a copy named by its content: the installer replaces the app's own, and one still at work cannot be overwritten or removed.
async function copyWatcher(helper, folder) {
  const program = await fs.promises.readFile(helper), name = `watcher-${createHash('sha256').update(program).digest('hex').slice(0, 16)}.exe`;
  const file = path.join(folder, name);
  await fs.promises.mkdir(folder, { recursive: true });
  for (const other of await fs.promises.readdir(folder)) {
    if (/^watcher-.*\.exe$/i.test(other) && other !== name) await fs.promises.rm(path.join(folder, other), { force: true }).catch(() => {});
  }
  const whole = await fs.promises.readFile(file).then(kept => kept.equals(program), () => false);
  if (!whole) await fs.promises.writeFile(file, program);
  return file;
}

const watcherPid = answer => /^[1-9]\d*\r?\n$/.test(answer) ? Number(answer) : null;

// ask: runs the helper, or the given copy of it, and lets the last argument answer before it ends. attached: whether the app is in its job, without which nothing it starts is sure to outlive it.
function createUpdateStarter({ helper, ask, attached, failed, localAppData = process.env.LOCALAPPDATA, temp = os.tmpdir(), program = process.execPath,
  startedAt = () => Math.floor(process.getCreationTime()), statfs = fs.promises.statfs, kill = process.kill.bind(process) }) {
  function endUpdate(pid) {
    try { kill(pid); } catch (error) { if (error.code !== 'ESRCH') failed('watcher not ended', error); }
  }

  // The watcher installs only after this word on the helper's input, which is its own too: an app that is gone or has given up has closed it, and the watcher ends.
  // The word goes out in the very step that answers the caller, who therefore has the pid of every watcher that goes on.
  function confirm(child, resolve) {
    let said = '';
    child.stdin?.on('error', error => failed('watcher not told to go on', error));
    child.stdout?.on('data', text => {
      said += text;
      if (!watcherPid(said)) return;
      child.stdin.write(GO_ON);
      resolve(said);
    });
  }

  // Resolves with the watcher's pid once it is ready: the app may quit, and endUpdate calls the install off while the app is still here.
  // Rejects with EPERM for whatever Windows refused, ENOSPC, UPDATE_RUNNING, or another failure as it came.
  async function startUpdate({ installer, version, profile }) {
    if (!attached()) throw new Error('No update can be installed: the app is not in its process job.');
    try {
      await assertRoom(installer, temp, path.dirname(program), statfs);
      const watcher = await copyWatcher(helper, path.join(localAppData, 'agentrix-updater'));
      const args = ['update', String(process.pid), String(startedAt()), profile, program, APP_GUID, version, installer, ...INSTALLER_ARGS];
      // The install folder must not be in use as the current one of any program.
      const pid = watcherPid(await ask(args, { timeout: WATCHER_TIMEOUT_MS, cwd: path.dirname(watcher) }, watcher, confirm));
      if (!pid) throw new Error('The watcher gave no pid.');
      return pid;
    } catch (error) {
      failed('update not started', error);
      if (error.code === ANOTHER_WATCHER) throw Object.assign(new Error('Another watcher is at work.', { cause: error }), { code: 'UPDATE_RUNNING' });
      if (error.code !== PROGRAM_REFUSED && !error.syscall?.startsWith('spawn')) throw error;
      throw Object.assign(new Error('The update was refused.', { cause: error }), { code: 'EPERM', windowsError: Number(error.stderr) || null });
    }
  }
  return { startUpdate, endUpdate };
}

// On Windows the main process joins a job that ends every process it started, and all of theirs, the moment it is gone.
// What must outlive the app starts outside the job. Without a job (another system, or a failed attach) everything opens as before.
function createProcessJob({ integrationDir, shell, platform = process.platform, log = message => console.error(message),
  runSync = execFileSync, runHelper = execFile, start = spawn, exists = fs.existsSync, installs = cliInstalls, ...update }) {
  const helper = path.join(integrationDir, 'process-job.exe');
  let job = null;
  const failed = (what, error) => log(`Process job: ${what}: ${String(error.stderr || error.message).trim()}`);
  const ask = (args, options = {}, program = helper, hear = () => {}) => new Promise((resolve, reject) => {
    const settings = { windowsHide: true, encoding: 'utf8', timeout: HELPER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, ...options };
    hear(runHelper(program, args, settings, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr })); else resolve(stdout);
    }), resolve);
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

  // Resolves once the program runs and rejects with the code spawn would give. Without Explorer it rejects: started inside the job it would end with the app.
  async function startOutside(file, args = [], env = undefined) {
    if (!job) {
      try {
        return await new Promise((resolve, reject) => {
          const child = start(file, args, { stdio: 'ignore', env, detached: true });
          child.once('error', reject);
          child.unref();
          if (child.pid !== undefined) resolve(true);
        });
      } catch (error) {
        // Here the refusals above cannot be told from the rest of UNKNOWN.
        throw platform === 'win32' && error.code === 'UNKNOWN' ? Object.assign(error, { code: 'EPERM' }) : error;
      }
    }
    try { await ask(['start', file, ...args], { timeout: START_TIMEOUT_MS, env }); return true; } catch (error) {
      if (error.code !== PROGRAM_REFUSED) {
        failed('program not started', error);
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

  return { attach, openOutside, startOutside, list, ...createUpdateStarter({ helper, ask, failed, attached: () => !!job, ...update }),
    helper: platform === 'win32' && exists(helper) ? helper : null };
}

module.exports = { createProcessJob, installsCli };
