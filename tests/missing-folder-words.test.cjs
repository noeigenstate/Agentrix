// A project folder that was deleted or moved: the conversation says so for every CLI, as a new terminal does, and a message sent then comes back.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');

const safeStorage = { isEncryptionAvailable: () => false };
// The real runtimes with a program that is there: only the folder they start it in can be missing.
function fixture(t, agent, program = process.execPath) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-gone-')), cwd = path.join(root, 'project'), events = [], settled = [];
  fs.mkdirSync(cwd);
  const resolveExecutable = async () => program, env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root, CODEX_HOME: root };
  const router = createRouter({ settings: { get: () => ({}) }, emit: event => events.push(event),
    claude: createClaudeRuntime({ directory: path.join(root, 'claude'), safeStorage, resolveExecutable, inspectCli: async () => ({ status: 'ok', version: '2.1.318' }) }),
    codex: createCodexRuntime({ resolveExecutable }), agy: createAgyRuntime({ dataDir: path.join(root, 'agy'), resolveExecutable }),
    settleStart: (_spec, reason) => settled.push(reason),
    resolveSpec: (id, cli) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent: cli, cwd, env, model: null }) });
  t.after(async () => { await router.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { router, cwd, events, settled };
}
const GONE = '对话所在的文件夹不存在，可能已被移动或删除。请把它放回原处，或从新位置重新添加项目。';
const send = ({ router }, id, text = id) => router.send('t', router.snapshot('t').runtimeSessionId, { clientMessageId: id, text, images: [] }, 'owner');
const told = events => events.flatMap(({ type, payload }) => type === 'error' ? [payload.message] : type === 'session.state' && payload.reason ? [payload.reason] : []);

for (const agent of ['claude', 'codex', 'agy']) test(`${agent}: a start in a folder that is gone says so, and the message sent with it comes back with that reason`, async t => {
  const f = fixture(t, agent);
  fs.rmSync(f.cwd, { recursive: true });
  // Claude Code starts its program with the first message, the others with the conversation.
  const start = f.router.start('t', { agent });
  if (agent === 'claude') await start;
  const sent = send(f, 'm1');
  await Promise.all([assert.rejects(sent, { message: GONE }), agent !== 'claude' && assert.rejects(start, { message: GONE })]);
  assert.deepEqual([...new Set(told(f.events))], [GONE], 'nothing speaks of a missing program or of a code');
  if (agent !== 'claude') assert.deepEqual(f.settled, [GONE], 'the pane keeps the reason');
  assert.ok(!f.events.some(({ type, payload }) => type === 'input.receipt' && payload.status !== 'rejected'));
});

test('a program that is missing while the folder is there keeps its own words', async t => {
  const f = fixture(t, 'codex', path.join(os.tmpdir(), 'no-such-codex-program'));
  await assert.rejects(f.router.start('t', { agent: 'codex' }), { message: '未找到 Codex 程序，请在设置中安装。' });
});
