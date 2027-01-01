// A CLI whose program was uninstalled, may not run or is no program while the app is open: the owner is told so and what to do next.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createRemoteClaudeProcess } = require('../electron/features/ssh/codex-process.cjs');

const safeStorage = { isEncryptionAvailable: () => false };
const denied = () => { throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn' }); };
// The real runtimes, for a program the test puts there or not.
function fixture(t, agent, { spawnProcess, launchRemote, spec } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-program-')), cwd = path.join(root, 'project'), program = path.join(root, 'cli.exe'), events = [];
  fs.mkdirSync(cwd);
  const resolveExecutable = async () => program, own = { resolveExecutable, ...(spawnProcess && { spawnProcess }) };
  const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root, CODEX_HOME: root };
  const claude = createClaudeRuntime({ directory: path.join(root, 'claude'), safeStorage, resolveExecutable, launchRemote, inspectCli: async () => ({ status: 'ok', version: '2.1.318' }) });
  const router = createRouter({ settings: { get: () => ({}) }, emit: event => events.push(event), claude,
    codex: createCodexRuntime(own), agy: createAgyRuntime({ dataDir: path.join(root, 'agy'), ...own }),
    resolveSpec: (id, cli) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent: cli, cwd, env, model: null, ...spec }) });
  t.after(async () => { await router.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // What the message sent with the start comes back with.
  const reason = async () => {
    const start = router.start('t', { agent });
    if (agent === 'claude') await start; else start.catch(() => {});
    return router.send('t', router.snapshot('t').runtimeSessionId, { clientMessageId: 'm', text: 'hi', images: [] }, 'owner').then(() => null, error => error.message);
  };
  return { claude, cwd, env, events, program, reason };
}
const MISSING = /^没有找到 Claude Code 的程序（ENOENT），尚未发送消息。.*请重新安装，或检查它的位置，然后再发送一次。$/;
const refused = name => new RegExp(`^没有权限运行 ${name}（(?:EPERM|EACCES)），尚未发送消息。.*然后再发送一次。$`);
const broken = name => new RegExp(`^${name} 的程序文件无法运行（(?:UNKNOWN|EFTYPE|ENOEXEC)），尚未发送消息。.*重新安装，然后再发送一次。$`);

// macOS and Linux hand a file that is no program to sh, which starts and ends with an error of its own.
const refusesText = process.platform === 'win32';

test('claude: a program that is missing, refused or no program is told as such, with the next step', async t => {
  const gone = fixture(t, 'claude');
  assert.match(await gone.reason(), MISSING);
  assert.match(gone.events.find(({ type }) => type === 'error').payload.message, MISSING);
  if (!refusesText) return;
  const bad = fixture(t, 'claude');
  fs.writeFileSync(bad.program, 'no program', { mode: 0o755 });
  assert.match(await bad.reason(), broken('Claude Code'));
});

test('claude: a member whose folder is gone is not told of a missing program', async t => {
  const f = fixture(t, 'claude'), events = [];
  fs.copyFileSync(process.execPath, f.program);
  const session = f.claude.create({ owner: 'dispatch', kind: 'local', projectId: 'p', terminalId: 'r', runtimeSessionId: 'r', agent: 'claude', role: 'Backend',
    cwd: path.join(f.cwd, 'gone'), env: f.env, model: null, permissions: 'full' }, event => events.push(event));
  await session.start();
  await assert.rejects(session.send({ clientMessageId: 'm', text: 'hi', images: [] }), /^Error: Claude Code 的程序还在，但没能启动（ENOENT），.*文件夹可能已被移动或删除/);
  await session.close();
});

for (const [number, words] of [[2, /^服务器上没有找到 Claude Code 的程序，或对话所在的文件夹（ENOENT）/], [13, /^服务器不允许运行 Claude Code，.*（EACCES）/],
  [8, /^服务器上 Claude Code 的程序文件无法运行（ENOEXEC）/]]) test(`claude over a server: the worker's bare error number ${number} is told in words`, async t => {
  const connection = { events: new EventEmitter(), close() {}, request: async op => {
    if (op === 'claude-check') return { version: '2.1.318', release: true };
    throw new Error(`[Errno ${number}] As the server says it`);
  } };
  const f = fixture(t, 'claude', { spec: { kind: 'ssh' }, launchRemote: async () => ({ connection, cwd: '/srv/project', spawn: options => createRemoteClaudeProcess(connection, options) }) });
  const reason = await f.reason();
  assert.match(reason, words); assert.match(reason, /然后再发送一次。$/); assert.doesNotMatch(reason, /Errno|As the server/);
});

for (const [agent, name] of [['codex', 'Codex'], ['agy', 'Antigravity']]) test(`${agent}: a program the system refuses is told as such`, async t => {
  assert.match(await fixture(t, agent, { spawnProcess: denied }).reason(), refused(name));
  const noProgram = () => { throw Object.assign(new Error('spawn ENOEXEC'), { code: 'ENOEXEC', syscall: 'spawn' }); };
  assert.match(await fixture(t, agent, { spawnProcess: noProgram }).reason(), broken(name));
  if (!refusesText) return;
  const bad = fixture(t, agent);
  fs.writeFileSync(bad.program, 'no program', { mode: 0o755 });
  assert.match(await bad.reason(), broken(name));
});

test('agy: a data folder that may not be written is no refused program', async t => {
  const denies = () => { throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM', syscall: 'open' }); };
  assert.equal(await fixture(t, 'agy', { spawnProcess: denies }).reason(), '无法启动 Google Antigravity CLI（agy）会话。');
});
