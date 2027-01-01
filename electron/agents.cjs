const { spawn, execFile } = require('node:child_process');
const { adapters, adapterOf, onPath } = require('./features/cli-adapters/registry.cjs');
const { mergePath, createStoredPathReader, variable } = require('./features/claude-runtime/path-env.cjs');
const { ownPid } = require('./shared/own-child.cjs');

const AGENT_PACKAGES = Object.freeze(Object.fromEntries(adapters().flatMap(({ manifest: { id, install } }) => install.npm ? [[id, install.npm]] : [])));
// Questions this close together share one search for programs that are missing.
const LOOK_AGAIN_MS = 5000;

class AgentsManager {
  constructor(options = {}) {
    const { env = process.env, platform = process.platform, detect = onPath, launch = spawn, onChange = () => {}, translate = text => text,
      timeout = 10 * 60 * 1000, storedPath = createStoredPathReader(), now = Date.now } = options;
    Object.assign(this, { inherited: env, storedPath, now, platform, detect, launch, onChange, t: translate, timeout });
    this.installers = new Map(adapters().map(({ manifest, settingsInstall }) => [manifest.id, settingsInstall(options)]));
    this.installing = null; this.message = ''; this.error = '';
    this.stored = null; this.looking = null; this.lookedAt = -Infinity; this.sighted = null; this.told = null;
  }
  // The app's environment as it is now. Windows never changes the PATH of a running program, so what its stored PATH has beyond
  // it is added once that was read: npm is found, installs and updates (cli-updates.cjs) with it.
  get env() {
    if (!this.stored) return this.inherited;
    const key = Object.keys(this.inherited).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
    return { ...this.inherited, [key]: mergePath(variable(this.inherited, 'PATH'), this.stored, this.inherited) };
  }
  // Existing isolated desktop checks should not depend on tools installed on the test host.
  get isolated() { return !!this.inherited.AGENTRIX_DATA_DIR && this.inherited.AGENTRIX_TEST_AGENTS !== '1'; }
  // Each CLI's install state alone, for callers that ask often: getState also looks for npm.
  cliStates() {
    const { env, isolated } = this;
    return Object.fromEntries(adapters().map(({ manifest: { id, command } }) => {
      const installer = this.installers.get(id);
      return [id, isolated ? { installed: true } : installer.peek()
        ?? { installed: installer.detect?.(env) ?? this.detect(command, env) }];
    }));
  }
  // Asked while a program is missing, main looks for it again: one installed while the app is open is told through onChange.
  getState() {
    const clis = this.cliStates(), npm = this.detect('npm', this.env);
    this.told = JSON.stringify([clis, npm]);
    if (!(npm && Object.values(clis).every(cli => cli.installed)) && this.now() - this.lookedAt >= LOOK_AGAIN_MS) void this.lookAgain();
    return { ...clis, npm, installing: this.installing, message: this.message, error: this.error };
  }
  lookAgain() {
    if (this.isolated) return Promise.resolve();
    this.lookedAt = this.now();
    return this.looking ??= this.findInstalled().catch(() => {}).finally(() => { this.looking = null; });
  }
  async findInstalled() {
    const { told } = this;
    if (this.platform === 'win32') this.stored = await this.storedPath(this.inherited) ?? this.stored;
    const { env } = this, clis = this.cliStates();
    const sighted = adapters().map(({ manifest }) => manifest)
      .filter(({ id, command }) => this.installers.get(id).detect?.(env) || this.detect(command, env)).map(({ id }) => id);
    // A command that turned up since the last look is searched for by its CLI's own search, once: a shim without its program stays missing.
    const fresh = sighted.filter(id => this.sighted && !this.sighted.has(id) && !clis[id].installed);
    this.sighted = new Set(sighted);
    await Promise.allSettled(fresh.map(async id => this.installers.get(id).refresh?.(this.inherited)));
    if (told && told !== JSON.stringify([this.cliStates(), this.detect('npm', this.env)])) this.changed();
  }
  changed() { const state = this.getState(); this.onChange(state); return state; }
  install(agent) {
    if (typeof agent !== 'string' || !Object.hasOwn(AGENT_PACKAGES, agent)) throw new Error(this.t('无效的编码助手。'));
    if (this.installing) throw new Error(this.t('已有编码助手正在安装，请稍候。'));
    this.message = ''; this.error = '';
    this.installing = agent;
    if (this.detect('npm', this.env)) return this.runInstall(agent);
    return this.lookAgain().then(() => {
      if (this.detect('npm', this.env)) return this.runInstall(agent);
      this.installing = null; this.error = this.t('需要先安装 Node.js');
      return this.changed();
    });
  }
  runInstall(agent) {
    this.changed();
    return new Promise(resolve => {
      let child, timer, output = '', finished = false, timedOut = false;
      const finish = error => {
        if (finished) return;
        finished = true; clearTimeout(timer); this.installing = null;
        this.error = error ? `${error}${output ? '\n' + output : ''}` : '';
        this.message = error ? '' : this.t('安装完成，请重启项目的终端；新终端会识别新命令。');
        // An agent just installed is searched for before the state is told, so it reads as installed.
        Promise.resolve().then(() => error || this.installers.get(agent).refresh?.(this.env)).catch(() => {}).then(() => resolve(this.changed()));
      };
      try {
        const { env } = this;
        // Only the fixed map reaches cmd.exe; renderer input is never part of a shell command.
        child = this.platform === 'win32'
          ? this.launch('cmd.exe', ['/d', '/s', '/c', `npm install -g ${AGENT_PACKAGES[agent]}`], { env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
          : this.launch('npm', ['install', '-g', AGENT_PACKAGES[agent]], { env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
        const collect = data => { output = (output + data.toString()).slice(-2000); };
        child.stdout?.on('data', collect); child.stderr?.on('data', collect);
        child.once('error', error => finish(`${this.t('安装失败。')} ${error.message}`));
        child.once('close', code => finish(timedOut ? this.t('安装超时，请重试。') : code === 0 ? '' : this.t('安装失败。')));
        timer = setTimeout(() => {
          timedOut = true;
          const stop = () => { child.kill(); finish(this.t('安装超时，请重试。')); };
          // Killing only cmd.exe leaves npm running, so stop its process tree before releasing the lock.
          const pid = this.platform === 'win32' && ownPid(child);
          if (pid) execFile('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, stop);
          else stop();
        }, this.timeout);
      } catch (error) { finish(`${this.t('安装失败。')} ${error.message}`); }
    });
  }
}

// Main also compares these snapshots to publish changes when its locators refresh independently of npm.
module.exports = { AGENT_PACKAGES, AgentsManager, onPath, claudeState: adapterOf('claude').install.stateOf, codexState: adapterOf('codex').install.stateOf };
