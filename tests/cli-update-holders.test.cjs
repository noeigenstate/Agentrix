const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCliUpdates } = require('../electron/features/updates/cli-updates.cjs');
const { listProcesses, endProcesses, programKey } = require('../electron/features/updates/program-holders.cjs');

// The program file of an npm install, and the shim, Node and shell that run it; no real process is listed, stopped or ended.
const FILE = 'C:\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
const SH = 'C:\\Git\\usr\\bin\\sh.exe', NODE = 'C:\\node\\node.exe', SCRIPT = 'C:\\npm/node_modules/@openai/codex/bin/codex.js';
const NPM = ['cmd.exe', ['/d', '/s', '/c', 'npm install -g @openai/codex@latest']], STOP = [FILE, ['app-server', 'daemon', 'stop']];
const SELF = 5, BUSY = '有会话或角色在运行，结束后再更新。';
const IN_USE ='Codex CLI 的程序文件正被下面的进程使用，Agentrix 不会结束它们。请结束它们后再更新：';
// A process as listed: `created` is its creation time (a parent is created before its child); `started` is what the owner reads.
const row = (pid, parent, file, command, created = String(pid * 10), started = '2026-12-07 02:00') => ({ pid, parent, file, command, created, started });
// The launchers npm puts above the program: its shell shim and Node running the package's bin script, with the program's arguments.
const shim = (pid, parent, args, created) => row(pid, parent, SH, `"${SH}" /c/npm/codex ${args}`, created);
const node = (pid, parent, args, created) => row(pid, parent, NODE, `${NODE} ${SCRIPT} ${args}`, created);
const codex = (pid, parent, args, created, started) => row(pid, parent, FILE, `"${FILE}"${args ? ` ${args}` : ''}`, created, started);
// The resident daemon (listed with the \\?\ prefix), an exec-server whose launchers outlived the shell that started them, and
// a daemon of another program file of the same name, which no update touches.
const SERVICES = [
  row(10, 9, `\\\\?\\${FILE}`, `"${FILE}" app-server --listen unix:// --analytics-default-enabled --managed-daemon`),
  codex(11, 9, 'app-server daemon pid-update-loop'),
  shim(20, 19, 'exec-server'), node(21, 20, 'exec-server'), row(22, 21, FILE.toUpperCase(), `${FILE} exec-server`),
  row(30, 29, 'C:\\packages\\codex.exe', 'C:\\packages\\codex.exe app-server --listen unix:// --managed-daemon')];
// Holders that are not stopped: a conversation in the owner's terminal, this app's own session, and an exec-server whose shell still runs.
const OTHERS = [
  row(39, 1, 'C:\\Windows\\wt.exe', 'wt.exe'), row(40, 39, 'C:\\Git\\usr\\bin\\bash.exe', 'bash --login -i'),
  node(41, 40, ''), codex(42, 41, '', '420', '2026-12-10 09:15'),
  row(SELF, 1, 'C:\\Agentrix\\Agentrix.exe', 'Agentrix.exe'), codex(50, SELF, 'app-server --listen stdio://', '500', '2026-12-10 10:00'),
  shim(60, 40, 'exec-server'), node(61, 60, 'exec-server'), codex(62, 61, 'exec-server', '620', '2026-12-10 11:30')];
const ORPHAN = SERVICES.slice(2, 5);

// A process table. The CLI's stop command ends its daemons; `end` ends a listed process only while its number, creation time
// and program file still match, unless `stubborn`; `reuse` changes the table just before the first process is ended, as a
// process that exits after the check and whose number another program takes.
function machine(rows, { stubborn = false, replies = [], reuse = null, onStop = null } = {}) {
  const table = new Map(rows.map(entry => [entry.pid, entry])), launches = [], ended = [], kills = [];
  let listed = 0;
  const launch = (file, args) => {
    launches.push([file, args]);
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    const stopping = file === FILE && args.join(' ') === STOP[1].join(' ');
    if (stopping && !stubborn) for (const entry of [...table.values()]) if (/--managed-daemon|daemon pid/.test(entry.command) && entry.file.endsWith(FILE)) table.delete(entry.pid);
    if (stopping) onStop?.(table);
    const reply = stopping ? { code: 0 } : replies.shift()?.(table) ?? { code: 0 };
    void Promise.resolve().then(() => { if (reply.stderr) child.stderr.emit('data', Buffer.from(reply.stderr)); child.emit('close', reply.code); });
    return child;
  };
  const reused = () => { reuse?.(table); reuse = null; };
  const end = async targets => {
    reused(); ended.push(targets);
    for (const { pid, created, file } of stubborn ? [] : targets) {
      const entry = table.get(pid);
      if (entry?.created === created && (!file || entry.file === file)) table.delete(pid);
    }
  };
  // taskkill /pid N /t: the number's whole tree, whoever holds it now.
  const tree = pid => [pid, ...[...table.values()].filter(entry => entry.parent === pid && entry.pid !== pid).flatMap(entry => tree(entry.pid))];
  const kill = (file, args, options, done) => { reused(); kills.push([file, args]); if (!stubborn) for (const pid of tree(Number(args[1]))) table.delete(pid); done(null); };
  const processes = async () => { listed += 1; return [...table.values()].map(entry => ({ ...entry })); };
  return { table, launches, ended, kills, launch, kill, end, processes, listed: () => listed };
}
function fakeAgents(states) {
  const agents = { env: { PATH: 'x' }, state: { claude: { installed: false }, codex: { installed: false }, agy: { installed: false }, installing: null, ...states },
    getState() { return agents.state; }, changed() { return agents.state; } };
  agents.installers = new Map(['claude', 'codex', 'agy'].map(id => [id, { refresh: async () => { agents.state[id] = { ...agents.state[id], ...agents.next?.[id] }; } }]));
  return agents;
}
const npmCodex = () => fakeAgents({ codex: { installed: true, version: '0.174.0', via: 'npm-vendor' } });
const updates = (host, options = {}) => createCliUpdates({ env: {}, platform: 'win32', self: SELF, launch: host.launch, kill: host.kill,
  end: host.end, processes: host.processes, programs: { codex: () => FILE }, agents: npmCodex(), ...options });
// Updates codex on a machine where nothing may be ended: nothing runs, and the reason names the holders.
async function refused(rows, options = {}) {
  const host = machine(rows), state = await updates(host, options).update('codex');
  assert.deepEqual([host.launches, host.ended, host.kills], [[], [], []], 'neither npm, the stop command nor any ending runs');
  assert.equal(host.table.size, rows.length);
  return state.codex;
}

test('only background services hold the program: the CLI stops its daemon, the orphaned exec-server and its launchers end, then npm updates', async () => {
  const host = machine(SERVICES), agents = npmCodex();
  agents.next = { codex: { version: '0.177.0' } };
  const state = await updates(host, { agents }).update('codex');
  assert.deepEqual(host.launches, [STOP, NPM], 'the daemon is stopped once by its own command, before npm runs');
  assert.deepEqual(host.ended, [[{ pid: 22, created: '220', file: FILE.toUpperCase() }, { pid: 21, created: '210', file: NODE },
    { pid: 20, created: '200', file: SH }]],
    'the exec-server, then the Node and shell launchers above it, each with what proves it is the same process');
  assert.deepEqual([host.kills, [...host.table.keys()]], [[], [30]], 'no tree is ended by number; a daemon of another program file keeps running');
  assert.deepEqual([state.codex.error, state.codex.message], [null, '已更新，现在是 0.177.0。']);
});

test('another holder stops the update: nothing is ended and each holder is named with what it runs and when it started', async () => {
  const result = await refused([...SERVICES, ...OTHERS]);
  assert.equal(result.error, [IN_USE,
    '进程 42：codex.exe（2026-12-10 09:15 启动）',
    '进程 50：codex.exe app-server（2026-12-10 10:00 启动）',
    '进程 62：codex.exe exec-server（2026-12-10 11:30 启动）'].join('\n'));
  assert.equal(result.command, 'npm install -g @openai/codex@latest', 'the command stays beside the reason');
  assert.equal(result.updating, false);
});

test('a conversation whose prompt names the daemon is not a service', async () => {
  const result = await refused([codex(70, 9, 'exec fix the app-server daemon crash')]);
  assert.equal(result.error, `${IN_USE}\n进程 70：codex.exe exec（2026-12-07 02:00 启动）`);
});

test('a quoted prompt with escaped quotes that names the daemon is one argument, not a service', async () => {
  await refused([codex(70, 9, 'exec "fix \\"app-server daemon\\" now" --managed-daemon')]);
  await refused([codex(71, 9, 'app-server "daemon stop"')]);
});

test('a daemon word that is not in its place is no service: app-server with a profile named daemon', async () => {
  await refused([codex(70, 9, 'app-server --listen stdio:// --profile daemon')]);
  await refused([codex(71, 9, 'exec app-server daemon'), codex(72, 9, '--managed-daemon app-server')]);
});

test('an unquoted program path with spaces is the program, not its arguments', async () => {
  const file = 'C:\\work\\my app-server daemon dir\\codex.exe';
  const result = await refused([row(70, 9, file, file)], { programs: { codex: () => file } });
  assert.equal(result.error, `${IN_USE}\n进程 70：codex.exe（2026-12-07 02:00 启动）`);
});

test('a conversation whose prompt names exec-server is not an orphaned service, even when its launcher exited', async () => {
  const result = await refused([node(21, 20, 'exec explain exec-server'), codex(22, 21, 'exec explain exec-server')]);
  assert.equal(result.error, `${IN_USE}\n进程 22：codex.exe exec（2026-12-07 02:00 启动）`);
});

test('a holder whose command line cannot be read, or whose creation time is unknown, is never ended', async () => {
  await refused([codex(70, 9, ''), { ...codex(71, 9, 'exec-server'), command: '' }, { ...codex(72, 9, 'app-server daemon'), created: '' }]);
  await refused([{ ...codex(73, 9, 'exec-server'), command: '"C:\\other\\codex.exe" exec-server' }]);
});

test('a process number taken by another program after the check is not ended: every ending names the same process', async () => {
  const other = row(20, 1, 'C:\\Windows\\notepad.exe', 'notepad.exe', '900');
  const host = machine(ORPHAN, { reuse: table => { table.delete(22); table.delete(20); table.set(20, other); } });
  await updates(host).update('codex');
  assert.deepEqual([host.kills, host.table.get(20)], [[], other], 'the program that took the number keeps running');
  assert.deepEqual(host.ended.flat().map(({ pid, created }) => `${pid}@${created}`), ['22@220', '21@210', '20@200']);
});

test('a service that started a process still running is another holder: nothing it started, nor the service, is ended', async () => {
  // The orphaned exec-server runs a dev server that opened Notepad.
  const working = [...ORPHAN, row(23, 22, NODE, 'node.exe dev-server.js', '230'), row(24, 23, 'C:\\Windows\\notepad.exe', 'notepad.exe', '240')];
  assert.match((await refused(working)).error, new RegExp(`^${IN_USE}\\n进程 22：CODEX\\.EXE exec-server（`));
  // This app is the service's grandchild: codex 10 -> cmd 11 -> this app.
  const grandchild = await refused([codex(10, 9, 'app-server daemon pid-update-loop', '100'), row(11, 10, 'C:\\Windows\\System32\\cmd.exe', 'cmd', '110'),
    row(SELF, 11, 'C:\\Agentrix\\Agentrix.exe', 'Agentrix.exe', '120')]);
  assert.equal(grandchild.error, `${IN_USE}\n进程 10：codex.exe app-server（2026-12-07 02:00 启动）`);
  // A process that names the service's number as its parent but is older than the service was started by an earlier process.
  const host = machine([...ORPHAN, row(23, 22, 'C:\\Windows\\notepad.exe', 'notepad.exe', '100')]);
  await updates(host).update('codex');
  assert.deepEqual(host.ended.flat().map(({ pid }) => pid), [22, 21, 20], 'a process older than the service is not its child');
});

test('only the console host in the Windows folder is not counted as a started process', async () => {
  const conhost = file => [...ORPHAN, row(23, 22, file, `${file} 0xffffffff -ForceV1`, '230'), row(25, 21, file, file, '250')];
  const host = machine(conhost('C:\\WINDOWS\\system32\\conhost.exe'));
  await updates(host, { env: { SystemRoot: 'C:\\Windows' } }).update('codex');
  assert.deepEqual([host.ended.flat().map(({ pid }) => pid), [...host.table.keys()]], [[22, 21, 20], [23, 25]], 'the console hosts are not ended');
  await refused(conhost('C:\\tools\\conhost.exe'), { env: { SystemRoot: 'C:\\Windows' } });
  await refused(conhost('C:\\WINDOWS\\system32\\conhost.exe'), { env: {} });
});

test('a launcher that started another process still running keeps its service: the service is another holder', async () => {
  const result = await refused([...ORPHAN, row(23, 21, FILE, `${FILE} exec-server`, '230')]);
  assert.equal(result.error, [IN_USE, '进程 22：CODEX.EXE exec-server（2026-12-07 02:00 启动）', '进程 23：codex.exe exec-server（2026-12-07 02:00 启动）'].join('\n'));
  await refused([...ORPHAN, row(23, 20, 'C:\\Git\\usr\\bin\\cat.exe', 'cat', '230')]);
});

test('npm\'s shim starting a bare "node" is a wrapper: it is found by its program file and script, not its first word', async () => {
  const bare = [row(21, 20, NODE, `"node" "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" exec-server`, '210'), codex(22, 21, 'exec-server', '220')];
  const host = machine(bare);
  await updates(host).update('codex');
  assert.deepEqual(host.ended.flat().map(({ pid }) => pid), [22, 21]);
  // The same words with other arguments, or another script, are a launcher that still runs.
  await refused([{ ...bare[0], command: `"node" "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" exec-server --x` }, bare[1]]);
  await refused([{ ...bare[0], command: '"node" "C:\\other\\codex.js" exec-server' }, bare[1]]);
});

test('a parent number reused by a later process is not a launcher to end', async () => {
  // The exec-server's Node exited; a newer Node running the same words took its number and is not ended.
  const host = machine([node(21, 7, 'exec-server', '900'), codex(22, 21, 'exec-server', '220')]);
  await updates(host).update('codex');
  assert.deepEqual([host.ended, host.kills, [...host.table.keys()]], [[[{ pid: 22, created: '220', file: FILE }]], [], [21]]);
});

test('a parent number reused by a later process does not keep an orphaned service running', async () => {
  const host = machine([row(21, 40, 'C:\\Windows\\explorer.exe', 'explorer.exe', '900'), row(40, 1, 'C:\\Git\\usr\\bin\\bash.exe', 'bash', '10'),
    codex(22, 21, 'exec-server', '220')]);
  const state = await updates(host).update('codex');
  assert.deepEqual([host.launches, host.ended.flat().map(({ pid }) => pid), [...host.table.keys()]], [[NPM], [22], [21, 40]]);
  assert.equal(state.codex.error, null);
});

test('a loop in the parent numbers ends the walk and keeps the service running', async () => {
  await refused([shim(20, 21, 'exec-server', '100'), node(21, 20, 'exec-server', '100'), codex(22, 21, 'exec-server', '300')]);
});

test('a service with this app among its ancestors is another holder', async () => {
  const result = await refused([row(SELF, 1, 'C:\\Agentrix\\Agentrix.exe', 'Agentrix.exe', '1'), row(9, SELF, NODE, 'node helper.js', '5'),
    codex(12, 9, 'app-server daemon pid-update-loop', '120')]);
  assert.match(result.error, /\n进程 12：codex\.exe app-server（/);
});

test('a quoted program path with spaces, other case and the \\\\?\\ prefix is still the program', async () => {
  const file = 'C:\\Program Files\\nodejs\\node_modules\\@openai\\codex\\bin\\codex.exe';
  const host = machine([row(10, 9, `\\\\?\\${file.toLowerCase()}`, `"\\\\?\\${file.toUpperCase()}" app-server daemon`)]);
  await updates(host, { programs: { codex: () => file } }).update('codex');
  assert.deepEqual(host.launches, [[file, STOP[1]], NPM]);
  assert.equal(programKey('\\\\?\\UNC\\Server\\Share\\Codex.EXE'), programKey('\\\\server\\share\\codex.exe'));
  assert.equal(programKey('\\\\?\\C:\\A\\..\\B\\codex.exe'), 'c:\\b\\codex.exe');
});

test('the owner reads only the number, the program name, a declared subcommand and the start, never other arguments', async () => {
  const result = await refused([codex(70, 9, 'exec --api-key sk-secret "C:\\Users\\<user>\\project" "my prompt"'),
    codex(71, 9, '--config key=sk-secret'), codex(72, 9, 'C:\\Users\\<user>\\notes.txt')]);
  assert.equal(result.error, [IN_USE, '进程 70：codex.exe exec（2026-12-07 02:00 启动）', '进程 71：codex.exe（2026-12-07 02:00 启动）',
    '进程 72：codex.exe（2026-12-07 02:00 启动）'].join('\n'));
});

test('a session or role that starts while holders are stopped stops the update before anything else runs', async () => {
  const before = machine(SERVICES);
  const one = await updates(before, { busy: () => before.listed() > 0 }).update('codex');
  assert.deepEqual([before.launches, before.ended, one.codex.error, one.codex.command], [[], [], BUSY, null], 'nothing is stopped');
  const stopped = machine(SERVICES);
  await updates(stopped, { roles: () => stopped.launches.length > 0 }).update('codex');
  assert.deepEqual([stopped.launches, stopped.ended], [[STOP], []], 'nothing is ended after the stop command');
  const ended = machine(ORPHAN);
  const three = await updates(ended, { roles: () => ended.ended.length > 0 }).update('codex');
  assert.deepEqual([ended.launches, ended.ended.length, three.codex.error], [[], 1, BUSY], 'npm does not start');
  const locked = () => ({ code: 4048, stderr: `npm error code EBUSY\nnpm error syscall copyfile ${FILE}` });
  const retried = machine([], { replies: [locked] });
  await updates(retried, { busy: () => retried.launches.length > 0 }).update('codex');
  assert.deepEqual(retried.launches, [NPM], 'npm is not run again');
});

test('a thrown or rejected process read ends 更新中 and says why', async () => {
  for (const processes of [() => { throw new Error('CIM unavailable'); }, async () => { throw new Error('CIM unavailable'); }]) {
    const changes = [], host = machine([]);
    const state = await updates(host, { processes, onChange: value => changes.push(value) }).update('codex');
    assert.deepEqual([state.codex.updating, state.codex.error, host.launches], [false, '更新失败。 CIM unavailable', []]);
    assert.equal(changes.at(-1).codex.updating, false, 'the window is told');
  }
});

test('with no stop command the list is read once before ending; an unreadable later list is said as such', async () => {
  const host = machine(ORPHAN);
  await updates(host).update('codex');
  assert.equal(host.listed(), 2, 'once to find the services and once to confirm they ended');
  for (const unreadable of [2, 3]) {
    const services = machine(SERVICES);
    let reads = 0;
    const state = await updates(services, { processes: () => (++reads === unreadable ? null : services.processes()) }).update('codex');
    assert.equal(state.codex.error, '读不到正在运行的进程，Agentrix 没有更新 Codex CLI，请稍后再试。');
    assert.deepEqual(services.launches.at(-1), STOP, 'npm does not run');
  }
});

test('a holder that appears after the services stop is named as in use and nothing is ended', async () => {
  const host = machine(SERVICES, { onStop: table => table.set(42, codex(42, 41, '', '420', '2026-12-10 09:15')) });
  const state = await updates(host).update('codex');
  assert.deepEqual([host.launches, host.ended], [[STOP], []]);
  assert.equal(state.codex.error, `${IN_USE}\n进程 42：codex.exe（2026-12-10 09:15 启动）`);
});

test('a background service that cannot be ended is named and npm does not run', async () => {
  const host = machine(SERVICES, { stubborn: true });
  const state = await updates(host).update('codex');
  assert.deepEqual(host.launches, [STOP]);
  assert.deepEqual(host.ended.flat().map(({ pid }) => pid), [10, 11, 22, 21, 20]);
  assert.equal(state.codex.error, ['无法结束占用 Codex CLI 程序文件的后台进程，请结束下面的进程后再更新：',
    '进程 10：codex.exe app-server（2026-12-07 02:00 启动）', '进程 11：codex.exe app-server（2026-12-07 02:00 启动）',
    '进程 22：CODEX.EXE exec-server（2026-12-07 02:00 启动）'].join('\n'));
});

test('a service that starts again during the update is stopped once more and npm runs again; still held, its holders are named', async () => {
  const restarted = table => { table.set(10, SERVICES[0]); return { code: 4048, stderr: `npm error code EBUSY\nnpm error syscall copyfile ${FILE}` }; };
  const host = machine([], { replies: [restarted] }), agents = npmCodex();
  agents.next = { codex: { version: '0.177.0' } };
  const state = await updates(host, { agents }).update('codex');
  assert.deepEqual(host.launches, [NPM, STOP, NPM]);
  assert.deepEqual([state.codex.error, state.codex.message], [null, '已更新，现在是 0.177.0。']);
  const twice = machine([], { replies: [restarted, restarted] });
  const failed = await updates(twice).update('codex');
  assert.equal(twice.launches.filter(([file]) => file === 'cmd.exe').length, 2, 'npm runs at most twice');
  assert.match(failed.codex.error, new RegExp('^Codex CLI 的下面这些后台进程结束后又启动了，程序文件仍被它们占用：\\n'
    + '进程 10：codex\\.exe app-server（2026-12-07 02:00 启动）\\nnpm error code EBUSY'), 'not told Agentrix leaves them running');
  assert.doesNotMatch(failed.codex.error, /不会结束/);
  const unknown = machine([], { replies: [restarted, () => ({ code: 4048, stderr: 'npm error code EBUSY' })] });
  const unnamed = await updates(unknown).update('codex');
  assert.match(unnamed.codex.error, /^程序文件正被占用，请关闭正在使用它的窗口后重试。/, 'with no holder found the general words stay');
});

test('outside Windows, for a CLI that declares no services, or when processes cannot be listed, the update runs as before', async () => {
  for (const [platform, agent, states, programs] of [
    ['linux', 'codex', { codex: { installed: true, version: '0.174.0', via: 'npm-prefix' } }, { codex: () => FILE }],
    ['win32', 'claude', { claude: { installed: true, version: '2.1.331', via: 'npm' } }, { claude: () => FILE }],
    ['win32', 'codex', { codex: { installed: true, version: '0.174.0', via: 'npm-vendor' } }, {}]]) {
    const host = machine([...SERVICES, ...OTHERS]);
    const state = await updates(host, { platform, agents: fakeAgents(states), programs }).update(agent);
    assert.equal(host.listed(), 0, `${platform} ${agent}: no process is listed`);
    assert.deepEqual([host.launches.length, host.ended.length, state[agent].error], [1, 0, null]);
  }
  const host = machine([...SERVICES, ...OTHERS]);
  const unlisted = await updates(host, { processes: async () => null }).update('codex');
  assert.deepEqual([host.launches, host.ended, unlisted.codex.error], [[NPM], [], null]);
});

test('the process list is read once through CIM in UTF-8 with full creation times, and an error or an unreadable answer is no list', async () => {
  const calls = [], answers = [[null, JSON.stringify({ pid: 5, parent: 1, file: null, command: null, created: null, started: '' })],
    [null, JSON.stringify([{ pid: 6, parent: 1, file: FILE, command: `${FILE} exec-server`, created: '60', started: '2026-12-07 02:00' }])],
    [new Error('powershell.exe ENOENT'), ''], [null, 'not json']];
  const run = (file, args, options, done) => { calls.push([file, args, options]); done(...answers.shift()); };
  assert.deepEqual(await listProcesses(run), [{ pid: 5, parent: 1, file: null, command: '', created: '', started: '' }], 'one process comes as an object');
  assert.deepEqual(await listProcesses(run), [row(6, 1, FILE, `${FILE} exec-server`)]);
  assert.deepEqual([await listProcesses(run), await listProcesses(run)], [null, null]);
  assert.deepEqual(calls[0].slice(0, 2).flat().slice(0, 4), ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command']);
  assert.match(calls[0][1][3], /OutputEncoding = \[Text\.Encoding\]::UTF8; Get-CimInstance Win32_Process/);
  assert.match(calls[0][1][3], /created = .*\[string\]\$_\.CreationDate\.ToFileTimeUtc\(\)/);
  assert.equal(calls[0][2].windowsHide, true);
});

// A PowerShell run that holds the given numbers and, when `answer` says so, writes the rows it reads for them.
function heldRun(answer) {
  const calls = [], said = [];
  const run = (file, args, options, done) => {
    const child = { stdout: new EventEmitter(), stdin: { on() {}, end: text => said.push(text) } };
    calls.push([file, args, options]);
    void Promise.resolve().then(() => { for (const chunk of answer) child.stdout.emit('data', chunk); done(null); });
    return child;
  };
  return { calls, said, run };
}

test('processes are ended in one call that holds each number while its creation time and program file are checked', async () => {
  const file = 'C:\\a\'b\\codex.exe', targets = [{ pid: 22, created: '220', file }, { pid: 21, created: '210', file: NODE },
    { pid: 20, created: '200', file: SH }, { pid: 19, created: '190', file }, { pid: 18, created: '', file }, { pid: 17, created: '170', file: null }];
  // Read while held: 22 is the same; 21 started at another time, 20 runs another program, 19 has exited, 18 and 17 were never known.
  const rows = [{ pid: 22, created: '220', file }, { pid: 21, created: '211', file: NODE }, { pid: 20, created: '200', file: 'C:\\Windows\\notepad.exe' },
    { pid: 18, created: '', file }, { pid: 17, created: '170', file: null }];
  const line = `${JSON.stringify(rows)}\r\n`, { calls, said, run } = heldRun([line.slice(0, 9), line.slice(9)]);
  await endProcesses(targets, run, { PATH: 'x' });
  assert.deepEqual(said, ['[22]\n'], 'only the process still the same is ended, through the handle held while it was checked');
  assert.equal(calls.length, 1);
  const [[program, args, { env, windowsHide }]] = calls;
  assert.deepEqual([program, args.slice(0, 3), windowsHide, env.PATH], ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command'], true, 'x']);
  assert.deepEqual(JSON.parse(env.AGENTRIX_END_PROCESSES), [22, 21, 20, 19, 18, 17], 'only numbers reach the script');
  assert.match(args[3], /GetProcessById\(\[int\]\$id\); \$null = \$p\.Handle;[^]*Get-CimInstance Win32_Process[^]*ReadLine\(\)[^]*\.Kill\(\)[^]*\.Dispose\(\)/,
    'the handle is opened before the check, the check reads CIM as the list does, and the end uses the held handle');
  assert.doesNotMatch(args[3], /codex|220|taskkill|Terminate|\/t\b/);
});

test('an unreadable or missing answer about the held processes ends none of them', async () => {
  for (const answer of [['not json\n'], ['{"pid":22,"created":"220","file":"C:\\\\x.exe"}\n'], ['[{"pid":22']]) {
    const { said, run } = heldRun(answer);
    await endProcesses([{ pid: 22, created: '220', file: FILE }], run);
    assert.deepEqual(said, answer[0].endsWith('\n') ? ['[]\n'] : [], 'nothing is named to end');
  }
});
