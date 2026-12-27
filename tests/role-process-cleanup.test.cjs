// Real programs: however a role's or a conversation's CLI ends, what it started ends with it, and nothing of anyone else does.
require('./fixtures/team-isolation.cjs');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { endOwnedProcesses, spawnOwned, keepOwned, endOwned } = require('../electron/features/agents/own-processes.cjs');
const { recordMainProcess } = require('../electron/features/agents/dispatch-control.cjs');

const windows = process.platform === 'win32', control = require.resolve('../electron/features/agents/dispatch-control.cjs');
// Notes its pid under its name and stays a minute.
const PROGRAM = "const fs=require('fs'),f=process.argv[1];fs.writeFileSync(f+'.part',String(process.pid));fs.renameSync(f+'.part',f);setTimeout(()=>{},60000)";
// What a CLI leaves: a program that detached itself, and one whose own starter is gone. Elsewhere than on Windows such a program is
// in no group of the CLI's, so there it leaves a background command.
const LEAVES = `const { spawn } = require('node:child_process'), fs = require('node:fs'), path = require('node:path');
const PROGRAM = ${JSON.stringify(PROGRAM)}, windows = process.platform === 'win32', quiet = { detached: windows, stdio: 'ignore', windowsHide: true };
module.exports = async (folder, stdio = 'ignore') => {
  const files = ['detached', 'orphan'].map(name => path.join(folder, name));
  spawn(process.execPath, ['-e', PROGRAM, files[0]], { ...quiet, stdio }).unref();
  spawn(process.execPath, ['-e', "require('child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{detached:process.platform==='win32',stdio:'ignore'}).unref()", PROGRAM, files[1]], quiet);
  while (!files.every(file => fs.existsSync(file))) await new Promise(resolve => setTimeout(resolve, 10));
};`;
const ENDS = `module.exports = how => { if (how === 'done') process.exit(0); if (how === 'failed') process.exit(3); if (how === 'crashed') process.abort(); };`;
const CLI = `const [folder, how] = process.argv.slice(2);
process.stdin.once('data', async () => { await require('./leaves.cjs')(folder); process.stdout.write('ready'); process.stdin.once('data', () => require('./ends.cjs')(how)); });`;
// Stands in for integration/dispatch.cjs beside the real process-job.exe.
const DISPATCH = `exports.runDetached = async file => { const { folder, how } = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
  if (how === 'pipe held') { const net = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); net.unref(); }
  await require('./leaves.cjs')(folder);
  require('node:fs').writeFileSync(require('node:path').join(folder, 'saved'), 'result');
  if (how === 'stopped') await new Promise(() => setInterval(() => {}, 1000));
  if (how === 'crashed') process.abort();
  if (how === 'failed') throw new Error('synthetic failure');
  return 0; };`;
const LEAD = `const fs = require('node:fs'), [folder, tools, control] = process.argv.slice(2), role = folder + '/role', log = fs.openSync(folder + '/log', 'ax');
process.stdin.once('data', async () => { await require('./leaves.cjs')(folder);
  const { launch, release } = require(control).outsideLauncher({ AGENTRIX_BOOTSTRAP: folder + '/pane.json' }, tools);
  const child = launch(process.execPath, ['-e', ${JSON.stringify(PROGRAM)}, role], { cwd: folder, env: process.env, detached: true, windowsHide: true, stdio: ['ignore', log, log] });
  child.once('spawn', () => { child.unref(); release(); (function wait() { if (fs.existsSync(role)) process.stdout.write('ready'); else setTimeout(wait, 10); })(); }); });`;

let root, tools, count = 0;
const errors = [];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const left = folder => ['detached', 'orphan'].map(name => Number(fs.readFileSync(path.join(folder, name), 'utf8')));
// Numbers seen gone: Windows may have given them to another program since, so no cleanup ends them again.
const seenGone = new Set();
const gone = async (pids, message) => {
  await waitFor(() => !pids.some(alive), message);
  for (const pid of pids) seenGone.add(pid);
};
const endLeft = pid => { if (!seenGone.has(pid)) try { process.kill(pid, 'SIGKILL'); } catch {} };
const place = () => { const folder = path.join(root, `scene ${++count}`); fs.mkdirSync(folder); return folder; };

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx role 进程-'));
  tools = path.join(root, 'tools'); fs.mkdirSync(tools);
  if (windows) execFileSync(process.execPath, [path.join(__dirname, '../scripts/build-ssh-askpass.cjs'), tools], { windowsHide: true });
  for (const [name, text] of Object.entries({ leaves: LEAVES, ends: ENDS, cli: CLI, dispatch: DISPATCH, lead: LEAD })) fs.writeFileSync(path.join(tools, `${name}.cjs`), text);
  endOwnedProcesses({ helper: windows ? path.join(tools, 'process-job.exe') : null, report: error => errors.push(error.message) });
});
after(async () => {
  for (const scene of fs.readdirSync(root).filter(name => name.startsWith('scene'))) {
    for (const name of ['detached', 'orphan', 'role']) try { endLeft(Number(fs.readFileSync(path.join(root, scene, name), 'utf8'))); } catch {}
  }
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

async function openCli(how, file = 'cli.cjs', ...more) {
  const folder = place();
  const child = spawnOwned(process.execPath, [path.join(tools, file), folder, ...(how ? [how] : []), ...more], { cwd: folder, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  child.stdin.write('start\n');
  await once(child.stdout, 'data');
  return { child, folder, pids: left(folder) };
}

// A CLI that ends after the one a test looks at has had its programs ended: the other's would be gone by now.
async function laterCliCleaned() {
  const { child, pids } = await openCli('done');
  child.stdin.write('go\n');
  await gone(pids, 'the later CLI takes its programs with it');
}

for (const how of ['done', 'failed', 'crashed', 'stopped']) {
  test(`a CLI that is ${how} takes what it started with it, and leaves another CLI's and the owner's programs alone`, async t => {
    const peer = await openCli('stopped'), own = await openCli(how), owners = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
    t.after(() => { owners.kill(); peer.child.kill(); });
    const ended = once(own.child, 'exit');
    if (how === 'stopped') own.child.kill('SIGKILL'); else own.child.stdin.write('go\n');
    const [code] = await ended;
    if (how !== 'crashed' && how !== 'stopped') assert.equal(code, how === 'done' ? 0 : 3, 'the exit is the CLI’s own');
    await gone(own.pids, 'what the CLI started ends');
    assert.deepEqual([peer.child.pid, ...peer.pids, owners.pid].map(alive), [true, true, true, true]);
    peer.child.kill('SIGKILL');
    await gone(peer.pids, 'the peer ends with its own');
    assert.deepEqual(errors.splice(0), []);
  });
}

test('what a resting CLI started runs on until its conversation closes', { skip: !windows && 'a kept group proves nothing there and is left alone' }, async () => {
  const { child, pids } = await openCli('done');
  keepOwned(child);
  child.stdin.write('go\n');
  await once(child, 'exit');
  await laterCliCleaned();
  assert.deepEqual(pids.map(alive), [true, true]);
  await Promise.all([endOwned(child), endOwned(child)]);
  assert.deepEqual(pids.map(alive), [false, false]);
  assert.deepEqual(errors.splice(0), []);
});

if (windows) {
  const helper = how => {
    const folder = place(), file = path.join(folder, 'run.json');
    fs.writeFileSync(file, JSON.stringify({ folder, how }));
    const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(control)}).runHelper(() => require(process.argv[1]), process.argv[1], process.argv[2])`, path.join(tools, 'dispatch.cjs'), file],
      { cwd: folder, detached: true, windowsHide: true, stdio: 'ignore' });
    return waitFor(() => fs.existsSync(path.join(folder, 'saved')), 'the role saves its result').then(() => ({ child, folder, pids: left(folder) }));
  };
  for (const how of ['done', 'failed', 'pipe held', 'crashed', 'stopped']) {
    test(`a role's helper that ends (${how}) takes the role's programs with it once the result is saved, and no other role's`, async t => {
      const peer = await helper('stopped'), own = await helper(how);
      t.after(() => peer.child.kill());
      if (how === 'stopped') own.child.kill('SIGKILL');
      await gone([own.child.pid, ...own.pids], 'the role leaves nothing');
      assert.equal(fs.readFileSync(path.join(own.folder, 'saved'), 'utf8'), 'result');
      assert.deepEqual([peer.child.pid, ...peer.pids].map(alive), [true, true, true]);
      peer.child.kill('SIGKILL');
      await gone(peer.pids, 'the other role ends with its own');
    });
  }

  test('a role a lead started goes on when the lead’s CLI ends, while the lead’s own programs end', async () => {
    const folder = path.join(root, `scene ${count + 1}`), opening = openCli('', 'lead.cjs', tools, control);
    recordMainProcess(folder);
    const { child, pids } = await opening, role = Number(fs.readFileSync(path.join(folder, 'role'), 'utf8'));
    child.kill('SIGKILL');
    await gone(pids, 'the lead’s programs end');
    assert.equal(alive(role), true);
    process.kill(role);
    await gone([role], 'the role ends');
  });

  test('a program started outside gets its arguments, folder, environment and log, and tells its exit; without main it starts as before', async () => {
    const { outsideLauncher } = require(control), script = "console.log(JSON.stringify([process.argv.slice(1),process.cwd(),process.env.NAME]));console.error('err');process.exit(7)";
    const args = ['a b', 'say "hi"\\', '', '中文'];
    const run = async (folder, main) => {
      if (main) fs.writeFileSync(path.join(folder, 'main-process.json'), JSON.stringify(main));
      const log = fs.openSync(path.join(folder, 'log'), 'ax'), { launch, release } = outsideLauncher({ AGENTRIX_BOOTSTRAP: path.join(folder, 'pane.json') }, tools);
      const child = launch(process.execPath, ['-e', script, ...args], { cwd: folder, env: { ...process.env, NAME: '值' }, detached: true, windowsHide: true, stdio: ['ignore', log, log] });
      const [code] = await once(child, 'exit');
      release(); fs.closeSync(log);
      assert.ok(child.pid > 0);
      return [code, fs.readFileSync(path.join(folder, 'log'), 'utf8')];
    };
    const other = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore', windowsHide: true });
    const startedAt = Math.round(Date.now() - process.uptime() * 1000), here = place(), told = folder => JSON.stringify([args, folder, '值']) + '\nerr\n';
    assert.deepEqual(await run(here, { pid: other.pid, startedAt: Date.now() }), [7, told(here)]);
    const plain = place();
    const [plainCode, plainLog] = await run(plain), fallback = /Started inside the lead's process tree \(.+\): this role ends if the lead's CLI does\.\n/;
    assert.equal(plainCode, 7); assert.match(plainLog, fallback); assert.ok(plainLog.endsWith(told(plain)), plainLog);
    const main = place();
    assert.deepEqual(await run(main, { pid: process.pid, startedAt }), [7, told(main)], 'main itself has no tree to leave');
    const stale = place(), [code, log] = await run(stale, { pid: other.pid, startedAt: startedAt - 3_600_000 });
    assert.equal(code, 7); assert.match(log, fallback); assert.ok(log.endsWith(told(stale)), log);
    other.kill();
  });
}

// The CLI of the SDK's stand-in is a real Node process: this preload has each one leave a program behind.
function leavingClis(t) {
  const folder = place(), preload = path.join(folder, 'preload.cjs');
  fs.writeFileSync(preload, `if (!process.env.AGX_LEFT) { process.env.AGX_LEFT = '1'; require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(PROGRAM)}, ${JSON.stringify(folder)} + '/left-' + process.pid],
    { detached: process.platform === 'win32', stdio: 'ignore', env: { ...process.env, NODE_OPTIONS: '' } }).unref(); }`);
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require "${preload.replaceAll('\\', '/')}"`;
  t.after(() => { if (before === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before; for (const pid of all()) endLeft(pid); });
  const all = () => fs.readdirSync(folder).filter(name => /^left-\d+$/.test(name)).map(name => Number(fs.readFileSync(path.join(folder, name), 'utf8')));
  return { first: async () => { await waitFor(() => all().length === 1, 'the CLI leaves a program'); return all()[0]; } };
}
function claude(t, { owner, ...options } = {}) {
  const fake = fakeSdk({ cli: 'leaves', preflightSource: 'none', source: 'none', tokenSource: 'claude.ai', ...options });
  const session = createClaudeSession({ owner, kind: 'local', cwd: root, runtimeSessionId: 'r', model: 'one', effort: 'high', env: { CLAUDE_CONFIG_DIR: path.join(root, 'no-claude') } },
    () => {}, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath, credentials: { read: () => null },
      usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  t.after(async () => { await fake.kill(); await session.close(); });
  return { fake, session, send: text => session.send({ clientMessageId: text, text, images: [] }) };
}

test('a role whose Claude Code crashes leaves nothing behind', async t => {
  const clis = leavingClis(t), f = claude(t, { owner: 'dispatch', auto: false });
  await f.session.start(); await f.send('one');
  const pid = await clis.first();
  await f.fake.kill();
  await gone([pid], 'the background program of the crashed CLI ends');
});

test('a model change during a reply with a message waiting leaves nothing of the CLI before it', async t => {
  const clis = leavingClis(t), f = claude(t, { owner: 'gui', auto: false, interruptResult: { queued_turn_count: 1 } });
  await f.session.start(); await f.send('one');
  const pid = await clis.first(), waiting = f.send('two');
  waiting.catch(() => {});
  await f.session.applyRouting({ model: 'two', effort: 'high', fast: false });
  await gone([pid], 'the program of the CLI before the change ends');
  assert.equal(f.fake.alive().length, 0, 'the change retired that CLI');
});

test('a parked Claude conversation keeps the program its CLI left until it closes', { skip: !windows }, async t => {
  const clis = leavingClis(t), f = claude(t, { owner: 'gui' }), { query } = f.fake.sdk;
  // Claude Code names no MCP server: nothing of the process would be missed.
  f.fake.sdk.query = spec => Object.assign(query(spec), { mcpServerStatus: async () => [], supportedModels: async () => [], supportedCommands: async () => [] });
  await f.session.start(); await f.send('one');
  const pid = await clis.first();
  f.fake.emit({ type: 'system', subtype: 'init', session_id: f.fake.sessionId, apiKeySource: 'none', model: 'fake-model', mcp_servers: [] });
  await waitFor(() => f.session.parkable().ok, () => `the conversation can rest: ${f.session.parkable().reason}`);
  assert.equal(await f.session.park(), true);
  await waitFor(() => !f.fake.alive().length, 'the CLI leaves');
  await laterCliCleaned();
  assert.equal(alive(pid), true);
  await f.session.close();
  await gone([pid], 'the program ends with the conversation');
});

test('a Codex conversation whose server ends takes its programs with it', async () => {
  const cwd = place(), pidFile = path.join(cwd, 'detached');
  // The arguments of the real server run this file.
  fs.writeFileSync(path.join(cwd, 'app-server'), `require(${JSON.stringify(require.resolve('./fixtures/codex-app-server.cjs'))})`);
  const session = createCodexRuntime({ resolveExecutable: async () => process.execPath }).create({ owner: 'gui', cwd, projectId: 'p',
    env: { ...process.env, SYNTHETIC_CODEX_MODE: 'grandchild', SYNTHETIC_GRANDCHILD_PID: pidFile } }, () => {});
  await session.start();
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.equal(alive(pid), true);
  process.kill(session.pid, 'SIGKILL');
  await gone([pid], 'the program of the crashed server ends');
  await session.close();
});

// The arguments of the real agy run this file: the stand-in agy, which first leaves its programs and ends as the file `end` says.
const AGY = `const fs = require('node:fs'), path = require('node:path'), [tools, server] = ${JSON.stringify(['TOOLS', require.resolve('./fixtures/agy-acp/server.cjs')])};
process.argv.splice(2, 0, path.resolve('trace'), 'normal', 'acp');
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (text, ...rest) => write(String(text).replace('"sessionCapabilities"', '"loadSession":true,"sessionCapabilities"'), ...rest);
setInterval(() => { if (fs.existsSync('end')) require(tools + '/ends.cjs')(fs.readFileSync('end', 'utf8')); }, 20);
require(tools + '/leaves.cjs')(process.cwd()).then(() => require(server));`;
async function openAgy(t, owner) {
  const cwd = place();
  fs.writeFileSync(path.join(cwd, 'acp'), AGY.replace('"TOOLS"', () => JSON.stringify(tools)));
  const session = createAgyRuntime({ dataDir: cwd, resolveExecutable: async () => process.execPath }).create({ owner, cwd, projectId: 'p', runtimeSessionId: cwd,
    geminiDir: path.join(cwd, 'profile'), permissions: 'ask', env: process.env }, () => {});
  t.after(() => session.close());
  await session.start();
  const end = how => { fs.writeFileSync(path.join(cwd, 'part'), how); fs.renameSync(path.join(cwd, 'part'), path.join(cwd, 'end')); };
  return { session, end, pids: left(cwd) };
}

for (const how of ['done', 'failed', 'crashed', 'stopped']) {
  test(`an agy role and an agy conversation whose CLI is ${how} leave nothing behind, and another conversation keeps its own`, async t => {
    const [role, conversation, peer] = await Promise.all(['dispatch', 'gui', 'gui'].map(owner => openAgy(t, owner)));
    const ending = [role, conversation], clis = ending.map(({ session }) => session.pid);
    if (how === 'stopped') await Promise.all(ending.map(({ session }) => session.close())); else for (const { end } of ending) end(how);
    await gone([...clis, ...role.pids, ...conversation.pids], 'what the two CLIs started ends');
    assert.deepEqual([peer.session.pid, ...peer.pids].map(alive), [true, true, true]);
    await peer.session.close();
    await gone(peer.pids, 'the other conversation ends with its own');
    assert.deepEqual(errors.splice(0), []);
  });
}

test('a parked agy conversation keeps the programs its CLI left until it closes', { skip: !windows }, async t => {
  const { session, pids } = await openAgy(t, 'gui'), { pid } = session, orphan = pids[1];
  assert.deepEqual(session.parkable(), { ok: true });
  assert.equal(await session.park(), true);
  await gone([pid], 'the CLI leaves');
  await laterCliCleaned();
  assert.equal(alive(orphan), true);
  await session.close();
  await gone(pids, 'the programs end with the conversation');
  assert.deepEqual(errors.splice(0), []);
});
