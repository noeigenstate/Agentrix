// What a new user meets while Node.js, Git or a coding program is not there yet, or comes while the app is open.
require('./fixtures/team-isolation.cjs');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { AgentsManager } = require('../electron/agents.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');

const NODE = 'C:\\Program Files\\nodejs', TOOLS = 'D:\\tools';
// A Windows computer: `stored` is the PATH it keeps for new programs, `programs` the folder of each command. The app started with System32 alone.
function computer(options = {}) {
  const pc = { stored: null, programs: {}, reads: 0, launched: [], states: [], clock: 1000, env: { Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' } };
  pc.manager = new AgentsManager({ env: pc.env, platform: 'win32', now: () => pc.clock, onChange: state => pc.states.push(state),
    storedPath: async () => { pc.reads++; return pc.stored; },
    detect: (name, env) => !!pc.programs[name] && env.Path.split(';').includes(pc.programs[name]),
    launch: (...args) => { const child = Object.assign(new EventEmitter(), { kill() {} }); pc.launched.push({ args, child }); return child; }, ...options });
  pc.installNode = () => { pc.stored = ['C:\\Windows\\System32', NODE]; pc.programs.npm = NODE; };
  return pc;
}

test('Node.js installed while the app is open is found in the stored PATH, and npm runs with that PATH', async () => {
  const pc = computer();
  assert.equal(pc.manager.getState().npm, false);
  await pc.manager.looking;
  assert.deepEqual(pc.states, [], 'nothing new is not announced');
  pc.installNode();
  pc.clock += 5000;
  pc.manager.getState();
  await pc.manager.looking;
  assert.equal(pc.states.at(-1)?.npm, true, 'the window hears of it without asking again');
  const done = pc.manager.install('codex');
  const { args: [file, args, { env }], child } = pc.launched[0];
  assert.deepEqual([file, args.at(-1)], ['cmd.exe', 'npm install -g @openai/codex']);
  assert.equal(env.Path, `C:\\Windows\\System32;${NODE}`);
  // Updates run npm with the manager's own environment, which follows later changes of the app's.
  pc.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  assert.deepEqual([pc.manager.env.Path, pc.manager.env.HTTPS_PROXY], [env.Path, 'http://127.0.0.1:1']);
  child.emit('close', 0);
  assert.equal((await done).error, '');
});

test('pressing install looks for npm at once, one press at a time, and says what is missing when there is none', async () => {
  const pc = computer();
  pc.manager.getState();
  await pc.manager.looking;
  const refused = pc.manager.install('codex');
  assert.throws(() => pc.manager.install('claude'), /已有编码助手正在安装/);
  const { error, installing } = await refused;
  assert.deepEqual([error, installing, pc.launched.length], ['需要先安装 Node.js', null, 0]);
  pc.installNode();
  const done = pc.manager.install('codex');
  await pc.manager.looking;
  assert.equal(pc.launched.length, 1, 'within the five seconds a question would wait');
  pc.launched[0].child.emit('close', 0);
  assert.equal((await done).error, '');
});

test('a coding program installed meanwhile is searched for once, questions close together read the PATH once, and nothing missing reads nothing', async () => {
  let found = { terminal: null, native: null, reason: 'not_found' }, searches = 0;
  const file = `${TOOLS}\\claude.exe`, terminal = { file, fileShown: file, version: '2.1.331', via: 'path' };
  const pc = computer({ claude: () => found, refreshClaude: async () => { searches++; }, agy: () => ({ installed: true }) });
  const ask = async () => { pc.clock += 5000; pc.manager.getState(); await pc.manager.looking; };
  await ask();
  pc.manager.getState(); pc.manager.getState();
  await pc.manager.looking;
  assert.deepEqual([pc.reads, searches], [1, 0]);
  // A shim without its program stays missing: the search is not repeated while it lies there.
  Object.assign(pc, { stored: [TOOLS], programs: { claude: TOOLS } });
  await ask(); await ask();
  assert.equal(searches, 1);
  pc.programs = {};
  await ask();
  pc.programs = { claude: TOOLS, codex: TOOLS, npm: TOOLS };
  found = { terminal, native: terminal };
  await ask();
  const { reads } = pc;
  await ask();
  assert.equal(pc.reads, reads);
  const isolated = computer();
  isolated.env.AGENTRIX_DATA_DIR = 'profile';
  isolated.manager.getState();
  assert.equal(isolated.reads, 0);
});

test('the agents page asks again when the window comes back while something is missing, and only while it is shown', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), heard = new Set();
  let asked = 0;
  const api = { getAgents: async () => { asked++; return { ok: true, value: null }; } };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: api,
    addEventListener: (name, listener) => name === 'focus' && heard.add(listener), removeEventListener: (_name, listener) => heard.delete(listener) } });
  const harness = hookHarness('src/features/agents/AgentsSettings.tsx', { './i18n': { t: text => text }, './platform': { isWindows: true },
    './native-words': { viaWords: via => via, installerCommand: () => '' }, './native-bridge.ts': { nativeBridge: () => null } });
  t.after(() => { harness.dispose(); if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
  const all = { claude: { installed: true }, codex: { installed: true }, agy: { installed: true }, installing: null, message: '', error: '' };
  const show = (npm, visible = true) => harness.render('AgentsSettings', { agents: { ...all, npm }, onChange() {}, visible });
  show(false, false);
  assert.deepEqual([asked, heard.size], [0, 0]);
  show(false);
  for (const listener of heard) listener();
  assert.equal(asked, 2, 'as it is shown and as the window comes back');
  show(true);
  assert.equal(heard.size, 0);
});

// A project on a computer whose programs the memory thread finds in `PATH` alone; `setup` changes that thread first.
async function recordTwice(t, { config, setup = () => {} }) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agentrix-first-days-'));
  const project = { kind: 'local', path: path.join(dir, 'project') }, userData = path.join(dir, 'app'), warnings = [], lines = [], exits = [];
  for (const folder of config ? ['objects', 'refs'] : ['']) fs.mkdirSync(path.join(project.path, config ? '.git' : '', folder), { recursive: true });
  if (config) for (const [name, text] of [['HEAD', 'ref: refs/heads/main\n'], ['config', config]]) fs.writeFileSync(path.join(project.path, '.git', name), text);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:path|GIT_CEILING_DIRECTORIES)$/i.test(name))), PATH: '' };
  const memory = createMainMemory({ userData, report: warning => warnings.push(warning), log: line => lines.push(line.reason), startWorker: () => {
    const thread = new Worker(`const { workerData } = require('node:worker_threads'); (${setup})(require); require(workerData.module);`,
      { eval: true, env, workerData: { memoryHost: true, userData, module: require.resolve('../electron/features/memory/ipc.cjs') } });
    exits.push(once(thread, 'exit').catch(() => {}));
    return thread;
  } });
  t.after(async () => { await memory.flush(); await Promise.all(exits); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const id of ['first', 'second']) {
    memory.record(project, project.path, { entries: [{ id, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: 'hello', occurred_at: 5 }] });
    await memory.openProjectMemory(project, 'worker-sessions', {});
  }
  const saved = folder => {
    const file = path.join(project.path, folder, 'memory.db');
    if (!fs.existsSync(file)) return [];
    using db = openMemoryDb(file, { readOnly: true });
    return db.prepare('SELECT id FROM timeline ORDER BY seq').all().map(row => row.id);
  };
  return { warnings, lines, saved };
}
const ONLY_GIT_CAN_TELL = '[core]\n\tbare = false\n[include]\n\tpath = more\n';

test('without Git a plain folder and an ordinary repository keep their records, and nothing is said', async t => {
  const plain = await recordTwice(t, {}), repository = await recordTwice(t, { config: '[core]\n\tbare = false\n' });
  assert.deepEqual([plain.saved('.agentrix'), plain.warnings], [['first', 'second'], []]);
  assert.deepEqual([repository.saved('.git/agentrix'), repository.warnings], [['first', 'second'], []]);
});

test('a repository only Git can read says once that Git is missing, not that it was slow', async t => {
  const { warnings, lines } = await recordTwice(t, { config: ONLY_GIT_CAN_TELL });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^有些项目记录未能保存。没有找到可用的 Git/);
  assert.deepEqual(lines, ['memory_git_missing', 'memory_git_missing']);
});

test('a Git that is there and ran out of time keeps the time-out words', async t => {
  const slow = require => {
    require('node:child_process').execFileSync = (_file, [command]) => {
      if (command !== '--version') throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
    };
  };
  const { warnings } = await recordTwice(t, { config: ONLY_GIT_CAN_TELL, setup: slow });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /Git 可能没有及时回应/);
});
