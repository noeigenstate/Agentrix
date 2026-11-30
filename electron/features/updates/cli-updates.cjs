const { spawn, execFile } = require('node:child_process');
const { adapters, adapterOf } = require('../cli-adapters/registry.cjs');
const { releaseVersion, updatePlan } = require('../cli-adapters/capabilities.mjs');

// The first check waits until the window and restored sessions are up; nothing on the startup path waits for it.
const CHECK_DELAY_MS = 20_000, CHECK_TIMEOUT_MS = 8000, UPDATE_TIMEOUT_MS = 5 * 60_000;
const REGISTRY = 'https://registry.npmjs.org/';
// On Windows npm reports EBUSY, or EPERM on an unlink or rename, when a running window holds the program file; that is not a rights problem.
const locked = text => /\bEBUSY\b|resource busy or locked/i.test(text) || (/\bEPERM\b/.test(text) && /\b(?:unlink|rename)\b/i.test(text));
// npm and the CLIs' own updaters say this when the install folder needs administrator rights.
const ELEVATION = /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted|administrator/i;

// A request that settles within `ms`, aborting the request when it does not.
function withTimeout(start, ms) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, ms); });
  return Promise.race([start(controller.signal), expired]).finally(() => clearTimeout(timer));
}

// Runs one fixed update command; resolves null on success, otherwise why it failed and the end of its output.
function runCommand({ launch, kill, platform, env }, [file, args], timeoutMs) {
  return new Promise(resolve => {
    let output = '', finished = false, timedOut = false, timer, child;
    const finish = reason => { if (finished) return; finished = true; clearTimeout(timer); resolve(reason && { ...reason, output: output.trim() }); };
    try {
      child = launch(file, args, { env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      const collect = data => { output = (output + data.toString()).slice(-2000); };
      child.stdout?.on('data', collect); child.stderr?.on('data', collect);
      child.once('error', error => finish({ error: error.message }));
      child.once('close', code => finish(timedOut ? { timeout: true } : code === 0 ? null : { code }));
      timer = setTimeout(() => {
        timedOut = true;
        // Killing only cmd.exe leaves npm running, so its whole tree is stopped.
        if (platform === 'win32' && child.pid) kill('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => child.kill());
        else child.kill();
      }, timeoutMs);
    } catch (error) { finish({ error: error.message }); }
  });
}

// Checks each npm-published CLI's latest release in the background and updates a CLI the way it was installed, on the owner's click.
// `agents` is the settings page's AgentsManager; `busy(agent)` says whether a local session of that CLI runs and `roles(agent)` whether a
// local role started through start_role runs it (Windows cannot replace files a running program holds); `programs[agent]()` is the
// program file a CLI's own updater runs as.
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));

function createCliUpdates({ agents, onChange = () => {}, translate: t = fill, env = process.env, platform = process.platform,
  fetch = globalThis.fetch, launch = spawn, kill = execFile, busy = () => false, roles = () => false, programs = {}, now = Date.now, setTimer = setTimeout,
  timeoutMs = CHECK_TIMEOUT_MS, updateTimeoutMs = UPDATE_TIMEOUT_MS }) {
  // Isolated profiles never reach the network, as the app's own update check (main.cjs); the agent opt-in that smokes set does not lift it.
  const offline = !!env.AGENTRIX_DATA_DIR;
  const entries = new Map(adapters().map(({ manifest: { id, install } }) => [id, { check: offline ? 'off' : install.npm ? 'pending' : 'unsupported',
    latest: null, checkedAt: null, updating: false, error: null, command: null, message: null }]));
  let checking = null, updating = null;
  const state = () => Object.fromEntries([...entries].map(([id, entry]) => [id, { ...entry }]));
  const changed = () => { const value = state(); onChange(value); return value; };

  // Only the package name leaves the machine: no cookies, no account, no project.
  const readLatest = name => withTimeout(async signal => {
    const response = await fetch(`${REGISTRY}${name.replace('/', '%2f')}/latest`, { headers: { accept: 'application/json' }, credentials: 'omit', signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const version = releaseVersion((await response.json())?.version);
    if (!version) throw new Error('unreadable');
    return version;
  }, timeoutMs);

  // Each CLI is asked once per run; `force` (the owner's 检查更新) asks again. A failure is kept on the row, never raised.
  function check(force = false) {
    if (offline) return Promise.resolve(state());
    if (checking) return checking;
    const due = [...entries].filter(([, entry]) => entry.check !== 'unsupported' && (force || entry.check === 'pending'));
    if (!due.length) return Promise.resolve(state());
    for (const [, entry] of due) entry.check = 'checking';
    changed();
    checking = Promise.all(due.map(([id, entry]) => readLatest(adapterOf(id).manifest.install.npm).then(
      version => { entry.latest = version; entry.check = 'done'; }, () => { entry.check = 'failed'; }).then(() => { entry.checkedAt = now(); })))
      .then(() => { checking = null; return changed(); });
    return checking;
  }
  function start() {
    if (!offline) setTimer(() => { void check(); }, CHECK_DELAY_MS).unref?.();
  }

  const failureWords = ({ code, error, timeout, output, missing }, label) => {
    const said = `${error ?? ''}\n${output ?? ''}`;
    return [missing ? t('没有找到 {label} 的程序文件。', { label }) : timeout ? t('更新超时。')
      : platform === 'win32' && locked(said) ? t('程序文件正被占用，请关闭正在使用它的窗口后重试。')
        : ELEVATION.test(said) ? t('需要管理员权限才能更新。Agentrix 不会提权，请在有权限的终端里自己运行下面的命令。')
          : error ? `${t('更新失败。')} ${error}` : t('更新失败（退出码 {code}）。', { code }),
    output].filter(Boolean).join('\n');
  };
  // The command's own words reach no shell except cmd.exe for npm's shim, and those come from the manifest, never the window.
  const commandLine = ({ runs, command }, program) => {
    const args = command.split(' ').slice(1);
    if (runs === 'self') return [program, args];
    return platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', command]] : ['npm', args];
  };
  async function run(agent, entry, plan, manifest) {
    const before = agents.getState()[agent]?.version, program = plan.runs === 'self' ? programs[agent]?.() : null;
    const failed = plan.runs === 'self' && !program ? { missing: true }
      : await runCommand({ launch, kill, platform, env: agents.env ?? env }, commandLine(plan, program), updateTimeoutMs);
    // The version is probed again either way: a failed update may still have replaced the program.
    try { await agents.installers.get(agent)?.refresh?.(agents.env ?? env); } catch {}
    agents.changed();
    const after = agents.getState()[agent]?.version;
    if (failed) Object.assign(entry, { error: failureWords(failed, manifest.install.label), command: plan.command });
    else entry.message = !after ? t('更新完成。') : after === before ? t('更新命令已运行完，版本仍是 {version}。', { version: after })
      : t('已更新，现在是 {version}。', { version: after });
  }
  async function update(agent) {
    const entry = entries.get(agent);
    if (!entry) throw new Error(t('无效的编码助手。'));
    if (offline) throw new Error(t('隔离的配置里不更新命令行工具。'));
    if (updating || agents.getState().installing) throw new Error(t('已有编码助手正在安装或更新，请稍候。'));
    const { manifest } = adapterOf(agent), plan = updatePlan(manifest, agents.getState()[agent], platform === 'win32');
    if (!plan?.runs) throw new Error(t('Agentrix 不替你运行这个更新，请自己在终端里运行它的更新命令。'));
    Object.assign(entry, { error: null, command: null, message: null });
    if (busy(agent) || roles(agent)) { entry.error = t('有会话或角色在运行，结束后再更新。'); return changed(); }
    updating = agent; entry.updating = true; changed();
    try { await run(agent, entry, plan, manifest); } finally { updating = null; entry.updating = false; }
    return changed();
  }
  return { state, check, start, update };
}

function registerCliUpdatesIpc({ handle, cliUpdates }) {
  handle('cli-updates:state', () => cliUpdates.state());
  handle('cli-updates:check', () => cliUpdates.check(true));
  handle('cli-updates:update', agent => cliUpdates.update(agent));
}

module.exports = { createCliUpdates, registerCliUpdatesIpc };
