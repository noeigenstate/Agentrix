// The long conversations scripts/open-latency-smoke.mjs opens must be whole to their readers, or the script measures a short one.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { agentOfModel } = require('../electron/features/cli-adapters/registry.cjs');
const STAND_IN = path.join(__dirname, 'fixtures', 'latency-codex-app-server.cjs'), MIB = 0.5;

async function scratch(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-latency-'))), cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { root, cwd, ...await import('../scripts/open-latency-fixtures.mjs') };
}

test('Claude Code reads every message of the generated conversation', async t => {
  const { root, cwd, writeTranscript } = await scratch(t), { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
  const { threadId, turns, marker, bytes } = await writeTranscript('claude', { claudeHome: root, cwd, mib: MIB });
  const before = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });
  process.env.CLAUDE_CONFIG_DIR = root;
  const messages = await getSessionMessages(threadId, { dir: cwd });
  assert.ok(turns > 10 && bytes >= MIB * 1024 * 1024);
  assert.equal(messages.length, turns * 4);
  assert.ok(messages.at(-1).message.content[0].text.includes(marker));
});

test('the Codex stand-in gives the generated conversation in pages, newest turn first', async t => {
  const { root, cwd, writeTranscript } = await scratch(t);
  const { threadId, turns, marker } = await writeTranscript('codex', { codexHome: root, cwd, mib: MIB });
  const child = spawn(process.execPath, [STAND_IN, 'app-server'], { cwd, env: { ...process.env, CODEX_HOME: root }, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise(resolve => child.once('close', resolve)), waiting = new Map();
  t.after(() => { child.kill(); return closed; });
  readline.createInterface({ input: child.stdout }).on('line', line => { const { id, ...answer } = JSON.parse(line); waiting.get(id)?.(answer); });
  const ask = (method, params) => new Promise(resolve => {
    waiting.set(waiting.size + 1, resolve);
    child.stdin.write(JSON.stringify({ id: waiting.size, method, params }) + '\n');
  });
  const resumed = await ask('thread/resume', { threadId, sandbox: 'read-only', approvalPolicy: 'on-request' });
  assert.deepEqual([resumed.result.thread.id, resumed.result.sandbox.type, resumed.result.approvalPolicy], [threadId, 'readOnly', 'on-request']);
  const read = [];
  for (let cursor = null; cursor !== null || !read.length;) {
    const { result } = await ask('thread/turns/list', { threadId, cursor, limit: 4, itemsView: 'full' });
    assert.ok(result.data.length > 0 && result.data.length <= 4);
    read.push(...result.data); cursor = result.nextCursor;
  }
  assert.deepEqual(read.map(turn => turn.id), Array.from({ length: turns }, (_, n) => `t${turns - 1 - n}`));
  assert.ok(read.every(turn => turn.status === 'completed' && turn.items.map(item => item.type).join() === 'userMessage,commandExecution,agentMessage'));
  assert.ok(read[0].items[2].text.includes(marker) && read[0].items[1].aggregatedOutput.length > 1000);
  const { result: last } = await ask('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded' });
  assert.deepEqual(last.data, [{ id: read[0].id, status: 'completed', items: [] }]);
  child.stdin.end();
  assert.equal(await closed, 0, 'it ends with its input');
});

test('the Codex stand-in answers --version at once', () => {
  assert.match(spawnSync(process.execPath, [STAND_IN, '--version'], { encoding: 'utf8', windowsHide: true, input: '' }).stdout, /^codex-cli \d+\.\d+\.\d+\r?\n$/);
});

test('the measured app finds the stand-ins and never the programs beside this Node', { skip: process.platform !== 'win32' && 'the script runs on Windows only' }, async t => {
  const { root, isolatedEnvironment } = await scratch(t), bin = path.join(root, 'bin');
  const folders = isolatedEnvironment({ bin, codexHome: root, claudeHome: root }, root, root).Path.split(path.delimiter);
  assert.equal(folders[0], bin);
  assert.ok(!folders.includes(path.dirname(process.execPath)));
});

test('the measured agent leads also while the app has found only the other one', async t => {
  const { root, leadSettings } = await scratch(t), { RoutingStore } = require('../electron/features/routing/store.cjs');
  for (const [agent, other] of [['codex', 'claude'], ['claude', 'codex']]) {
    fs.writeFileSync(path.join(root, 'routing-settings.json'), JSON.stringify(leadSettings(agent)));
    const store = new RoutingStore({ dataDir: root, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
      getProjects: () => [{ id: 'p', path: path.join(root, 'project') }], getAgents: () => ({ [other]: { installed: true } }) });
    t.after(() => store.close());
    const { effective, lead, leadAgent } = store.seatsInfo('p');
    assert.deepEqual([agentOfModel(effective[lead].model), leadAgent], [agent, null]);
  }
});
