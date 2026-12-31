// Records what a run costs the computer, from before the app starts until 30 seconds after it quit, as resources.json:
// processor, memory and graphics memory per group of processes, how many processes were seen, and which outlived the app.
// resource-sampler.cs does the looking; this file starts it, sorts the processes into groups and quits the app as the owner does.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { workerIds } = require('../../electron/features/cli-adapters/workers.cjs');
const { writeFileAtomic } = require('../../electron/atomic-write.cjs');
const { alive } = require('./driver.cjs');
const { programOf, ownFolders } = require('./program.cjs');

const INTERVAL_MS = 2000, QUIT_LIMIT_MS = 60000, CHECKS_MS = [1000, 5000, 30000], ANSWER_MS = 30000;
const GROUPS = ['window', 'graphics', 'main', 'helpers', 'cli', 'commands', 'driver'];
const COMMAND_LENGTH = 300;

const baseOf = file => path.win32.basename(file ?? '').toLowerCase().replace(/\.exe$/, '');
// A CLI's own program, also under its vendored name (codex-x86_64-pc-windows-msvc), or its npm package run by Node.
const CLI_PROGRAM = new RegExp('^(?:' + workerIds().join('|') + ')(?:-|$)');
const CLI_PACKAGE = /[\\/]node_modules[\\/](?:@anthropic-ai[\\/]claude-(?:code|agent-sdk)|@openai[\\/]codex)[\\/]/i;
// A command line that runs a script of one of these folders, written with either slash.
const scriptIn = folders => new RegExp('^"?[^"]*?"?\\s+"?(?:' + folders.map(folder => folder.split(/[\\/]/)
  .map(part => part.replace(/[.*+?^${}()|[\]]/g, '\\$&')).join('[\\\\/]')).join('|') + ')[\\\\/]', 'i');
const isIn = (file, folders) => folders.some(folder => {
  const inside = path.win32.relative(folder, file);
  return inside !== '' && !inside.startsWith('..') && !path.win32.isAbsolute(inside);
});

// The group of a process: `up` holds its ancestors, nearest first, up to the app's main process, or null when it is not under it.
// `own` holds the folders of the measured program's own scripts and helper programs.
function groupOf(proc, main, up, own) {
  if (proc.key === main.key) return 'main';
  if (!up) return 'driver';
  const base = baseOf(proc.file), command = proc.command ?? '';
  if (base === baseOf(main.file)) {
    const type = /\s--type=([\w-]+)/.exec(command)?.[1];
    if (type) return { renderer: 'window', 'gpu-process': 'graphics' }[type] ?? 'helpers';
    return CLI_PACKAGE.test(command) ? 'cli' : 'helpers';
  }
  if (CLI_PROGRAM.test(base) || base === 'node' && CLI_PACKAGE.test(command)) return 'cli';
  if (base === 'node' && scriptIn(own).test(command) || proc.file && isIn(proc.file, own)) return 'helpers';
  return 'commands';
}

// A command line for the results: no home folder, account or computer name, nothing that looks like a key, and not longer than needed.
function cleanCommand(command, { home = os.homedir(), user = os.userInfo().username, host = os.hostname() } = {}) {
  if (command === null || command === undefined) return null;
  const plain = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), anySlash = plain(home).replace(/\\\\|\//g, '[\\\\/]+');
  const text = command.replace(new RegExp(anySlash, 'gi'), '<home>')
    .replace(/((?:key|token|secret|password|passwd|authorization|bearer)["']?(?:\s*[=:]\s*|\s+)["']?(?:bearer\s+)?)[^\s"',;}]+/gi, '$1<secret>')
    .replace(/\b(?:sk|ghp|gho|xox[a-z]|AIza)[-_\w]{12,}/g, '<secret>').replace(/\b(?=[\w+/-]*\d)(?=[\w+/-]*[A-Za-z])[\w+-]{40,}={0,2}/g, '<secret>')
    .replace(new RegExp('\\b' + plain(user) + '\\b', 'gi'), '<user>').replace(new RegExp('\\b' + plain(host) + '\\b', 'gi'), '<host>');
  return text.length > COMMAND_LENGTH ? text.slice(0, COMMAND_LENGTH) + '…' : text;
}

// The processes seen and the looks taken, kept as the sampler sent them: a process gets its group once the main process is known.
class Record {
  constructor(own = ownFolders(programOf())) { Object.assign(this, { own, procs: new Map(), looks: [], mainPid: null, groups: new Map() }); }

  add(look, rolesRunning) {
    for (const proc of look.seen) this.procs.set(proc.key, proc);
    this.looks.push({ at: look.at, system: look.system, rolesRunning, procs: look.procs });
  }

  setMain(pid) {
    this.mainPid = pid;
    this.main = [...this.procs.values()].findLast(proc => proc.pid === pid) ?? null;
    this.groups.clear();
  }

  group(key) {
    if (!this.main) return 'driver';
    if (!this.groups.has(key)) this.groups.set(key, groupOf(this.procs.get(key), this.main, this.ancestors(key), this.own));
    return this.groups.get(key);
  }

  ancestors(key) {
    const up = [];
    for (let at = this.procs.get(key)?.parentKey; at; at = this.procs.get(at)?.parentKey) {
      up.push(at);
      if (at === this.main.key) return up;
    }
    return null;
  }

  sample(look, base) {
    const groups = Object.fromEntries(GROUPS.map(name => [name, { n: 0, cpu: 0, memMB: 0 }]));
    const plus = (total, value) => total === null || value === null ? null : total + value;
    for (const [key, running, cpu, memMB, gpuMB] of look.procs) {
      const group = groups[this.group(key)];
      group.cpu = plus(group.cpu, cpu);
      if (!running) continue;
      group.n += 1;
      group.memMB = plus(group.memMB, memMB);
      if (gpuMB) group.gpuMB = (group.gpuMB ?? 0) + gpuMB;
    }
    for (const group of Object.values(groups)) for (const key of ['cpu', 'memMB', 'gpuMB']) if (group[key]) group[key] = Math.round(group[key] * 10) / 10;
    return { t: look.at - base, rolesRunning: look.rolesRunning, system: look.system, groups };
  }

  seen() {
    const byGroup = Object.fromEntries(GROUPS.filter(name => name !== 'driver').map(name => [name, 0]));
    for (const key of this.procs.keys()) if (this.group(key) !== 'driver') byGroup[this.group(key)] += 1;
    return { total: Object.values(byGroup).reduce((sum, count) => sum + count, 0), byGroup };
  }

  // The app's processes still running in a look, as afterQuit lists them.
  left(look) {
    return look.procs.filter(([key, running]) => running && this.group(key) !== 'driver').map(([key, , cpu, memMB]) => {
      const { pid, file, command, startedAt, parent } = this.procs.get(key);
      return { pid, name: path.win32.basename(file ?? '') || null, group: this.group(key), command: cleanCommand(command), startedAt, parent, cpu, memMB };
    });
  }
}

// Starts the sampler and puts this driver under it, so it must run before the app starts. Windows only: elsewhere, or when it
// cannot start, it throws and the run goes on without resources.json.
async function startSampler({ intervalMs = INTERVAL_MS, onLook }) {
  if (process.platform !== 'win32') throw new Error('资源采样只支持 Windows');
  const code = "$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:BENCH_SAMPLER)); [BenchSampler]::Run(" + intervalMs + ')';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, BENCH_SAMPLER: path.join(__dirname, 'resource-sampler.cs') } });
  const waiting = new Map(), decoder = new StringDecoder('utf8');
  let text = '', errors = '', asked = 0;
  const fail = () => { for (const { reject } of waiting.values()) reject(new Error('资源采样进程已结束：' + errors.trim().slice(0, 300))); waiting.clear(); };
  child.on('error', error => { errors += error.message; fail(); });
  child.on('close', fail);
  child.stdin.on('error', () => {});
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdout.on('data', chunk => {
    text += decoder.write(chunk);
    for (let end; (end = text.indexOf('\n')) >= 0; text = text.slice(end + 1)) {
      const answer = JSON.parse(text.slice(0, end));
      if (answer.procs) onLook(answer);
      waiting.get(answer.look)?.resolve(answer);
      waiting.delete(answer.look);
    }
  });
  const ask = words => new Promise((resolve, reject) => {
    if (child.exitCode !== null) return reject(new Error('资源采样进程已结束：' + errors.trim().slice(0, 300)));
    const id = asked += 1, timer = setTimeout(() => { waiting.delete(id); reject(new Error('资源采样进程没有回答 ' + words)); }, ANSWER_MS);
    const settle = done => value => { clearTimeout(timer); done(value); };
    waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
    child.stdin.write(id + ' ' + words + '\n');
  });
  const stop = () => child.stdin.end();
  try {
    const { error } = await ask('track ' + process.pid);
    if (error) throw new Error('资源采样没能跟住进程（Windows 错误 ' + error + '）');
  } catch (error) { stop(); throw error; }
  return { pid: child.pid, look: () => ask('look'), count: () => ask('count'), kill: key => ask('kill ' + key), stop };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Asks the app to quit through the same request as its close button, its tray and its settings, and answers the question the
// app asks when conversations are still running the way an owner who quits does.
async function requestQuit({ app, page }) {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (...args) => {
      const { buttons = [], cancelId = 0 } = args.at(-1), quit = buttons.indexOf('退出应用');
      return { response: quit < 0 ? cancelId : quit, checkboxChecked: false };
    };
  });
  // The window goes away while it answers.
  page.evaluate(() => { void window.agentrix.quit(); }).catch(() => {});
}

// The recording of one run. `phase` marks where the run is; `quit` ends the app and looks at what it left.
class Resources {
  static async start({ file, own, intervalMs = INTERVAL_MS, checksMs = CHECKS_MS }) {
    const record = new Record(own), self = new Resources({ file, intervalMs, checksMs, record });
    self.sampler = await startSampler({ intervalMs, onLook: look => record.add(look, self.rolesRunning) });
    self.startedAt = Date.now();
    self.phase('open', self.startedAt);
    return self;
  }

  constructor(fields) { Object.assign(this, { rolesRunning: 0, phases: [], afterQuit: { exitMs: null, checks: [] } }, fields); }

  phase(name, at = Date.now()) {
    const last = this.phases.at(-1);
    if (last) last.to = at;
    this.phases.push({ name, from: at, to: null });
  }

  // Which process is the app's: Playwright starts it through a shell, so only the app itself knows its number.
  async setMain(app) {
    const pid = await app.evaluate(() => process.pid);
    await this.sampler.look();
    this.record.setMain(pid);
  }

  async quit(session) {
    const { mainPid } = this.record, at = Date.now();
    this.phase('quit', at);
    await requestQuit(session).catch(error => { this.quitError = error.message; });
    while (alive(mainPid) && Date.now() - at < QUIT_LIMIT_MS) await sleep(50);
    const gone = Date.now();
    this.afterQuit.exitMs = alive(mainPid) ? null : gone - at;
    this.phases.at(-1).to = gone;
    for (const afterMs of this.checksMs) {
      await sleep(Math.max(0, gone + afterMs - Date.now()));
      const look = await this.sampler.look();
      this.afterQuit.checks.push({ afterMs: look.at - gone, left: this.record.left(look) });
      this.last = look;
    }
  }

  // Ends what the app left, each by its number and start time, so it cannot weigh on the next run.
  async clear() {
    const left = this.last.procs.filter(([key, running]) => running && this.record.group(key) !== 'driver').map(([key]) => key);
    const failed = [];
    for (const key of left) if (!(await this.sampler.kill(key)).ended && alive(this.record.procs.get(key).pid)) failed.push(this.record.procs.get(key).pid);
    return { ended: left.length - failed.length, failed };
  }

  // Writes resources.json, its times counted from when the task was sent, or from the start in a run that sent none.
  async finish(sentAt) {
    const { record, file, intervalMs, startedAt, afterQuit } = this, base = sentAt ?? startedAt;
    const { counted, seen } = await this.sampler.count();
    this.sampler.stop();
    const value = { version: 1, intervalMs, cores: os.availableParallelism(), memoryTotalMB: Math.round(os.totalmem() / 2 ** 20), startedAt,
      samples: record.looks.map(look => record.sample(look, base)),
      phases: this.phases.map(({ name, from, to }) => ({ name, from: from - base, to: (to ?? Date.now()) - base })), seen: record.seen(), afterQuit };
    writeFileAtomic(file, JSON.stringify(value));
    return { file, missed: counted < 0 ? null : counted - seen, sampler: this.ownCost(), left: afterQuit.checks.at(-1)?.left.length ?? null };
  }

  // What the sampler itself used: the mean of its processor share (one core is 100) and its largest memory.
  ownCost() {
    const rows = this.record.looks.flatMap(look => look.procs.filter(([key, , cpu]) => this.record.procs.get(key)?.pid === this.sampler.pid && cpu !== null));
    const mean = rows.reduce((sum, row) => sum + row[2], 0) / rows.length;
    return { cpu: rows.length ? Math.round(mean * 100) / 100 : null, memMB: rows.length ? Math.max(...rows.map(row => row[3] ?? 0)) : null };
  }

  stop() { this.sampler.stop(); }
}

module.exports = { Resources, Record, startSampler, groupOf, cleanCommand, GROUPS };
