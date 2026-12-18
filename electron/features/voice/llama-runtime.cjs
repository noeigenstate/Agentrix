// The llama.cpp server used for graphics speech recognition (stt) and for the local corrector: one process each,
// listening only on 127.0.0.1 with a fresh random key, and always stopped by its own process ID.
const fsp = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const childProcess = require('node:child_process');
const { randomBytes } = require('node:crypto');
const manifest = require('./llama-manifest.json');
const { downloadAsset, extractLlamaArchive } = require('./archive.cjs');

const RUNTIME_DOWNLOAD_FAILED = '无法下载显卡推理运行库。';
const RUNTIME_VERIFY_FAILED = '显卡推理运行库校验失败。';
const START_TIMEOUT = 120 * 1000;
const IDLE_SLEEP_SECONDS = 300;
const MARKER = '.verified';
// Every server started by this app, so none outlives it holding graphics memory.
const live = new Set();

// The pinned build for this platform: the graphics one for backend when there is one, else the processor build.
function runtimeAsset(platform = process.platform, arch = process.arch, backend = 'cpu') {
  const builds = manifest.runtimes[`${platform}-${arch}`];
  if (!builds) return null;
  const kind = builds[backend] ? backend : builds.cpu ? 'cpu' : Object.keys(builds)[0];
  return { ...builds[kind], kind, urls: [manifest.runtimeBase + builds[kind].name] };
}

// The pinned files of a recognizer (section 'asr') or corrector ('correctors'), each on every model host.
function modelAssets(section, id) {
  const spec = manifest[section][id];
  return spec.files.map(file => ({ ...file, urls: manifest.modelHosts.map(host => `${host}/${spec.repository}/resolve/${spec.revision}/${file.name}?download=true`) }));
}
const modelFolder = (section, id) => manifest[section][id].repository.replace('/', '--');
const serverBinary = (directory, platform = process.platform) => path.join(directory, platform === 'win32' ? 'llama-server.exe' : 'llama-server');

async function runtimePresent(directory, asset, platform) {
  try {
    if ((await fsp.readFile(path.join(directory, MARKER), 'utf8')).trim() !== asset.sha256) return false;
    return (await fsp.stat(serverBinary(directory, platform))).size > 0;
  } catch { return false; }
}

// Downloads, verifies and unpacks the server into directory; a half-installed folder never replaces a whole one.
async function installRuntime(asset, directory, fetcher, signal, progress, platform = process.platform) {
  if (await runtimePresent(directory, asset, platform)) { progress(asset.size); return; }
  const archive = directory + (asset.name.endsWith('.zip') ? '.zip' : '.tar.gz');
  try { await downloadAsset(asset, archive, fetcher, signal, progress); }
  catch (error) { if (signal.aborted) throw error; throw new Error(/校验/.test(error.message) ? RUNTIME_VERIFY_FAILED : RUNTIME_DOWNLOAD_FAILED); }
  const temporary = await fsp.mkdtemp(directory + '.tmp-');
  try {
    await extractLlamaArchive(archive, temporary, signal);
    if (!(await fsp.stat(serverBinary(temporary, platform)).catch(() => null))?.size) throw new Error(RUNTIME_VERIFY_FAILED);
    await fsp.writeFile(path.join(temporary, MARKER), asset.sha256);
    signal.throwIfAborted();
    await fsp.rm(directory, { recursive: true, force: true });
    await fsp.rename(temporary, directory);
    await fsp.unlink(archive);
  } finally { await fsp.rm(temporary, { recursive: true, force: true }); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// Stops one process tree by its ID; never by program name.
function killPid(pid, { platform = process.platform, run = childProcess.execFile } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve();
  if (platform === 'win32') return new Promise(resolve => run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
  try { process.kill(pid, 'SIGKILL'); } catch { }
  return Promise.resolve();
}

function killAllSync() {
  for (const pid of live) {
    if (process.platform === 'win32') childProcess.spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    else try { process.kill(pid, 'SIGKILL'); } catch { }
  }
  live.clear();
}
let exitHook = false;

// The arguments after host, port and key. gpu false keeps every layer on the processor.
function serverArgs(role, { model, mmproj, gpu }, sleepSeconds = IDLE_SLEEP_SECONDS) {
  const device = gpu ? ['-ngl', '99'] : ['-ngl', '0', '--device', 'none'];
  if (role === 'corrector') {
    return ['-m', model, ...device, '--reasoning-budget', '0', '--cache-prompt', '-c', '1024', '-np', '1', '--sleep-idle-seconds', String(sleepSeconds)];
  }
  return ['-m', model, '--mmproj', mmproj, ...device, '-c', '4096', '-np', '1', '--sleep-idle-seconds', String(sleepSeconds)];
}

function childEnv(directory, platform) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTRIX_')));
  if (platform === 'linux') env.LD_LIBRARY_PATH = [directory, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  return env;
}

// One running llama-server. start() resolves once /health answers; request() adds the key.
class LlamaServer {
  constructor({ binary, args, spawn = childProcess.spawn, fetch = globalThis.fetch, platform = process.platform, startTimeout = START_TIMEOUT, kill = killPid }) {
    Object.assign(this, { binary, args, spawnProcess: spawn, fetch, platform, startTimeout, kill });
    this.lifetime = new AbortController();
  }
  start() { this.ready ??= this.launch(); return this.ready; }
  async launch() {
    this.port = await freePort();
    if (this.stopping) throw new Error('llama-server stopped while starting.');
    this.key = randomBytes(32).toString('hex');
    const args = ['--host', '127.0.0.1', '--port', String(this.port), '--api-key', this.key, ...this.args];
    const child = this.child = this.spawnProcess(this.binary, args, { cwd: path.dirname(this.binary), env: childEnv(path.dirname(this.binary), this.platform),
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    if (child.pid) live.add(child.pid);
    if (!exitHook) { exitHook = true; process.once('exit', killAllSync); }
    let log = '';
    child.stderr?.on('data', chunk => { log = (log + chunk).slice(-2000); });
    // A program that cannot be started (ENOENT, EACCES, ENOEXEC) ends the start at once, like an exit.
    const end = error => { live.delete(child.pid); this.exited = true; this.lifetime.abort(error); };
    child.once('exit', code => end(new Error(`llama-server exited (${code}): ${log.slice(-300)}`)));
    child.once('error', error => end(new Error(`llama-server could not start (${error?.code || error?.message}).`)));
    const { signal } = this.lifetime;
    const stopped = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    try {
      await Promise.race([this.waitHealthy(), stopped]);
      signal.throwIfAborted();
      return this;
    } catch (error) { await this.stop(); throw error; }
  }
  async waitHealthy() {
    const deadline = Date.now() + this.startTimeout;
    while (!this.lifetime.signal.aborted) {
      try { if ((await this.request('/health', { method: 'GET', signal: AbortSignal.timeout(2000) })).ok) return; } catch { }
      this.lifetime.signal.throwIfAborted();
      if (Date.now() > deadline) throw new Error('llama-server did not start in time.');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('llama-server stopped while starting.');
  }
  request(pathname, { method = 'POST', headers = {}, body, signal } = {}) {
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    return this.fetch(`http://127.0.0.1:${this.port}${pathname}`, { method, body, signal, headers: { ...headers, Authorization: `Bearer ${this.key}` } });
  }
  stop() { return this.stopping ??= this.terminate(); }
  async terminate() {
    this.lifetime.abort(new Error('llama-server stopped.'));
    const pid = this.child?.pid;
    if (!pid || this.exited) return;
    await this.kill(pid, { platform: this.platform });
    live.delete(pid);
  }
}

// The two servers, by role. ensure(role, files) starts the role's server, or restarts it when its files or device changed.
// A role's ensure and stop run one after another, so two callers never both start a server; after close() none starts.
function createLlamaRuntime({ binary, spawn, fetch, platform, startTimeout, kill, sleepSeconds } = {}) {
  const servers = new Map(), queues = new Map();
  let closed = false;
  function serial(role, task) {
    const run = (queues.get(role) || Promise.resolve()).then(task);
    queues.set(role, run.catch(() => {}));
    return run;
  }
  async function halt(role) { const entry = servers.get(role); servers.delete(role); await entry?.server.stop(); }
  const stop = role => serial(role, () => halt(role));
  async function ensure(role, files) {
    if (closed) throw new Error('llama-server runtime closed.');
    const key = JSON.stringify([files.model, files.mmproj || null, !!files.gpu]);
    // Only the choice is queued; the start runs outside it, so a stop or close during a slow start is not held up.
    const server = await serial(role, async () => {
      const current = servers.get(role);
      if (current?.key === key && !current.server.exited) return current.server;
      await halt(role);
      if (closed) throw new Error('llama-server runtime closed.');
      const next = new LlamaServer({ binary: binary(), args: serverArgs(role, files, sleepSeconds), spawn, fetch, platform, startTimeout, kill });
      servers.set(role, { key, server: next });
      next.start().catch(() => { if (servers.get(role)?.server === next) servers.delete(role); });
      return next;
    });
    return server.start();
  }
  function close() { closed = true; return Promise.all([...queues.keys()].map(stop)); }
  return { ensure, stop, close, get size() { return servers.size; } };
}

module.exports = { manifest, runtimeAsset, modelAssets, modelFolder, serverBinary, runtimePresent, installRuntime, killPid, serverArgs, LlamaServer,
  createLlamaRuntime, live, RUNTIME_DOWNLOAD_FAILED, RUNTIME_VERIFY_FAILED };
