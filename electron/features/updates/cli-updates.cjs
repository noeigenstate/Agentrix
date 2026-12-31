const { spawn, execFile } = require('node:child_process');
const { adapters, adapterOf } = require('../cli-adapters/registry.cjs');
const { releaseVersion, updatePlan } = require('../cli-adapters/capabilities.mjs');
const { listProcesses, endProcesses, holdersOf, describe } = require('./program-holders.cjs');
const { ownPid } = require('../../shared/own-child.cjs');

// The first check waits until the window and restored sessions are up; nothing on the startup path waits for it.
const CHECK_DELAY_MS = 20_000, CHECK_TIMEOUT_MS = 8000, UPDATE_TIMEOUT_MS = 5 * 60_000, STOP_TIMEOUT_MS = 30_000;
// How long the end of a finished command's output may still arrive.
const LAST_OUTPUT_MS = 1000;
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
// 'close' waits for everyone holding the output, so a process the command left running must not keep the update open.
function runCommand({ launch, kill, platform, env }, [file, args], timeoutMs) {
  return new Promise(resolve => {
    let output = '', finished = false, timedOut = false, timer, child;
    const finish = reason => { if (finished) return; finished = true; clearTimeout(timer); resolve(reason && { ...reason, output: output.trim() }); };
    try {
      child = launch(file, args, { env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      const collect = data => { output = (output + data.toString()).slice(-2000); };
      child.stdout?.on('data', collect); child.stderr?.on('data', collect);
      child.once('error', error => finish({ error: error.message }));
      const ended = code => finish(timedOut ? { timeout: true } : code === 0 ? null : { code });
      child.once('close', ended);
      child.once('exit', code => { clearTimeout(timer); timer = setTimeout(ended, LAST_OUTPUT_MS, code); });
      timer = setTimeout(() => {
        timedOut = true;
        // Killing only cmd.exe leaves npm running, so its whole tree is stopped.
        const pid = platform === 'win32' && ownPid(child);
        if (pid) kill('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, () => child.kill());
        else child.kill();
      }, timeoutMs);
    } catch (error) { finish({ error: error.message }); }
  });
}

// Checks each npm-published CLI's latest release in the background and updates a CLI the way it was installed, on the owner's click.
// `agents` is the settings page's AgentsManager; `busy(agent)` says whether a local session of that CLI runs and `roles(agent)` whether a
// local role started through start_role runs it (Windows cannot replace files a running program holds); `programs[agent]()` is the
// program file a CLI runs as. On Windows `processes()` lists the machine's processes, so that the services the CLI declares
// holding that file are stopped before an update (`end(targets)` ends listed processes that are still the same) and any other
// holder is named instead.
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match));

function createCliUpdates({ agents, onChange = () => {}, translate: t = fill, env = process.env, platform = process.platform,
  fetch = globalThis.fetch, launch = spawn, kill = execFile, busy = () => false, roles = () => false, programs = {}, now = Date.now, setTimer = setTimeout,
  processes = () => listProcesses(), end = targets => endProcesses(targets), self = process.pid,
  timeoutMs = CHECK_TIMEOUT_MS, updateTimeoutMs = UPDATE_TIMEOUT_MS, stopTimeoutMs = STOP_TIMEOUT_MS }) {
  // Isolated profiles never reach the network, as the app's own update check (main.cjs); the agent opt-in that smokes set does not lift it.
  const offline = !!env.AGENTRIX_DATA_DIR;
  const entries = new Map(adapters().map(({ manifest: { id, install } }) => [id, { check: offline ? 'off' : install.npm ? 'pending' : 'unsupported',
    latest: null, checkedAt: null, updating: false, error: null, command: null, message: null }]));
  let checking = null, rechecking = null, updating = null;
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

  // Each CLI is asked once per run; `force` (the owner's 检查更新) asks again, queuing one follow-up round if a check is already running.
  function check(force = false) {
    if (offline) return Promise.resolve(state());
    if (checking) {
      if (!force) return checking;
      return (rechecking ??= Promise.withResolvers()).promise;
    }
    const due = [...entries].filter(([, entry]) => entry.check !== 'unsupported' && (force || entry.check === 'pending'));
    if (!due.length) return Promise.resolve(state());
    for (const [, entry] of due) entry.check = 'checking';
    changed();
    checking = Promise.all(due.map(([id, entry]) => readLatest(adapterOf(id).manifest.install.npm).then(
      version => { entry.latest = version; entry.check = 'done'; }, () => { entry.check = 'failed'; }).then(() => { entry.checkedAt = now(); })))
      .then(() => {
        checking = null;
        const value = changed();
        if (rechecking) { const next = rechecking; rechecking = null; next.resolve(check(true)); }
        return value;
      });
    return checking;
  }
  let startTimer = null;
  function start() {
    if (offline) return;
    if (startTimer != null) clearTimeout(startTimer);
    startTimer = setTimer(() => { startTimer = null; void check(); }, CHECK_DELAY_MS);
    startTimer.unref?.();
  }
  // At quit: the background check that has not started yet never starts.
  function dispose() { clearTimeout(startTimer); startTimer = null; }

  const failureWords = ({ code, error, timeout, output, missing, held }, label) => {
    const said = `${error ?? ''}\n${output ?? ''}`;
    return [held ?? (missing ? t('没有找到 {label} 的程序文件。', { label }) : timeout ? t('更新超时。')
      : platform === 'win32' && locked(said) ? t('程序文件正被占用，请关闭正在使用它的窗口后重试。')
        : ELEVATION.test(said) ? t('需要管理员权限才能更新。Kapelo 不会提权，请在有权限的终端里自己运行下面的命令。')
          : error ? `${t('更新失败。')} ${error}` : t('更新失败（退出码 {code}）。', { code })),
    output].filter(Boolean).join('\n');
  };
  // The command's own words reach no shell except cmd.exe for npm's shim, and those come from the manifest, never the window.
  const commandLine = ({ runs, command }, program) => {
    const args = command.split(' ').slice(1);
    if (runs === 'self') return [program, args];
    return platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', command]] : ['npm', args];
  };
  // A session or role of the CLI may start while its program's holders are read and stopped; it is asked again before each step.
  const running = agent => busy(agent) || roles(agent);
  // The processes holding a CLI's `file`, read again at each step (null when they cannot be read), and the owner's words for them.
  const holding = (manifest, file) => {
    const { label } = manifest.install, named = (text, holders) => ({ held: `${text}\n${describe(holders, t, manifest)}` });
    const inUse = holders => named(t('{label} 的程序文件正被下面的进程使用，Kapelo 不会结束它们。请结束它们后再更新：', { label }), holders);
    const read = async () => { const list = await processes(); return list && holdersOf(list, file, manifest, { self, systemRoot: env.SystemRoot }); };
    return { read, named, inUse,
      // After the services were ended and npm still found the file held: the services there now started again.
      still: ({ services, others }) => ({ held: [services.length && named(t('{label} 的下面这些后台进程结束后又启动了，程序文件仍被它们占用：', { label }),
        services).held, others.length && inUse(others).held].filter(Boolean).join('\n') }),
      unread: { held: t('读不到正在运行的进程，Kapelo 没有更新 {label}，请稍后再试。', { label }) } };
  };
  // Windows cannot replace a program file a running process holds. The services the manifest declares holding `file` are
  // stopped, by the CLI's own stop command first and then by ending exactly the processes listed for them; any other holder
  // is named and left running. Null when the update may run, else why not.
  async function release(agent, manifest, file) {
    const { read, named, inUse, unread } = holding(manifest, file);
    const held = await read();
    if (!held || (!held.services.length && !held.others.length)) return null;
    if (held.others.length) return inUse(held.others);
    if (running(agent)) return { busy: true };
    const stops = [...new Map(held.services.filter(s => s.stop).map(s => [JSON.stringify(s.stop), s.stop])).values()];
    for (const stop of stops) await runCommand({ launch, kill, platform, env: agents.env ?? env }, [file, stop], stopTimeoutMs);
    const stopped = stops.length ? await read() : held;
    if (!stopped) return unread;
    if (stopped.others.length) return inUse(stopped.others);
    if (!stopped.services.length) return null;
    if (running(agent)) return { busy: true };
    await end(stopped.ending);
    const left = await read();
    if (!left) return unread;
    if (left.others.length) return inUse(left.others);
    return left.services.length ? named(t('无法结束占用 {label} 程序文件的后台进程，请结束下面的进程后再更新：', { label: manifest.install.label }),
      left.services) : null;
  }
  const lockedOut = failed => !!failed && !failed.held && !failed.busy && locked(`${failed.error ?? ''}\n${failed.output ?? ''}`);
  async function run(agent, entry, plan, manifest) {
    const before = agents.getState()[agent]?.version, program = programs[agent]?.() ?? null;
    const guarded = platform === 'win32' && !!manifest.install.update?.background?.length && !!program;
    const command = () => (plan.runs === 'self' && !program ? { missing: true }
      : runCommand({ launch, kill, platform, env: agents.env ?? env }, commandLine(plan, program), updateTimeoutMs));
    // Without services to look for, the command starts at once, as the row turns to 更新中.
    const attempt = async () => (guarded && await release(agent, manifest, program)) || (running(agent) ? { busy: true } : command());
    let failed = await attempt();
    // A declared service may start again between the check and npm's copy; it is looked for and stopped once more. When npm
    // still finds the file held, the processes holding it then are named.
    if (guarded && lockedOut(failed)) failed = await attempt();
    if (guarded && lockedOut(failed)) {
      const { read, still } = holding(manifest, program), now = await read();
      if (now && (now.services.length || now.others.length)) failed = { ...failed, ...still(now) };
    }
    // The version is probed again either way: a failed update may still have replaced the program.
    try { await agents.installers.get(agent)?.refresh?.(agents.env ?? env); } catch {}
    agents.changed();
    const after = agents.getState()[agent]?.version;
    if (failed?.busy) entry.error = t('有会话或角色在运行，结束后再更新。');
    else if (failed) Object.assign(entry, { error: failureWords(failed, manifest.install.label), command: plan.command });
    else entry.message = !after ? t('更新完成。') : after === before ? t('更新命令已运行完，版本仍是 {version}。', { version: after })
      : t('已更新，现在是 {version}。', { version: after });
  }
  async function update(agent) {
    const entry = entries.get(agent);
    if (!entry) throw new Error(t('无效的编码助手。'));
    if (offline) throw new Error(t('隔离的配置里不更新命令行工具。'));
    if (updating || agents.getState().installing) throw new Error(t('已有编码助手正在安装或更新，请稍候。'));
    const { manifest } = adapterOf(agent), plan = updatePlan(manifest, agents.getState()[agent], platform === 'win32');
    if (!plan?.runs) throw new Error(t('Kapelo 不替你运行这个更新，请自己在终端里运行它的更新命令。'));
    Object.assign(entry, { error: null, command: null, message: null });
    if (busy(agent) || roles(agent)) { entry.error = t('有会话或角色在运行，结束后再更新。'); return changed(); }
    updating = agent; entry.updating = true; changed();
    // Any failure, even one thrown before the command starts, ends 更新中 and is said on the row.
    try { await run(agent, entry, plan, manifest); } catch (error) {
      Object.assign(entry, { error: `${t('更新失败。')} ${error?.message ?? error}`, command: plan.command });
    } finally { updating = null; entry.updating = false; }
    return changed();
  }
  return { state, check, start, update, dispose };
}

function registerCliUpdatesIpc({ handle, cliUpdates }) {
  handle('cli-updates:state', () => cliUpdates.state());
  handle('cli-updates:check', () => cliUpdates.check(true));
  handle('cli-updates:update', agent => cliUpdates.update(agent));
}

module.exports = { createCliUpdates, registerCliUpdatesIpc };
