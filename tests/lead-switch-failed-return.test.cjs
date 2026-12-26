// After a lead move that failed, the conversation it stopped answers the next message, also one sent before the window has heard of the session that took over.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createSdkLoader } = require('../electron/features/claude-sdk/runtime.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const HELD = 'Hold this owner turn', CHANGED = /会话已变化/;

// The real SDK with the offline Claude Code of the lead-switch smoke, whose held turn never confirms its stop.
async function pane(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-return-')), cli = path.join(dir, 'claude.mjs'), configDir = process.env.CLAUDE_CONFIG_DIR;
  fs.writeFileSync(cli, `import { createRequire } from 'node:module';
    process.argv.splice(2, 0, 'claude'); createRequire(import.meta.url)(${JSON.stringify(path.join(__dirname, 'fixtures/claude-sdk-cli.cjs'))});`);
  fs.writeFileSync(path.join(dir, 'hold-turn'), '');
  process.env.CLAUDE_CONFIG_DIR = dir;
  const env = { PATH: path.dirname(process.execPath), HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir, AGENTRIX_FAKE_OUTPUT: dir, AGENTRIX_FAKE_ECHO: '1',
    AGENTRIX_FAKE_API_SOURCE: 'none', AGENTRIX_FAKE_TOKEN_SOURCE: 'claude.ai', ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) };
  const claude = createClaudeRuntime({ directory: dir, safeStorage: { isEncryptionAvailable: () => false }, loadSdk: createSdkLoader(), resolveExecutable: async () => cli,
    inspectCli: async () => ({ path: cli, version: '2.1.317' }) });
  let target = null;
  const router = createRouter({ claude, agy: claude, settings: { get: () => ({}) }, emit() {}, chooseSwitchTarget: () => target,
    checkSwitchTarget: async () => { throw Object.assign(new Error('agy_auth_required'), { code: 'agy_auth_required' }); },
    resolveSpec: id => ({ agent: 'claude', owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, cwd: dir, model: 'm', env }),
    reserveLeadHandoff: () => ({ file: path.join(dir, 'handoff.md') }) });
  t.after(async () => {
    await router.close(); await claude.close();
    if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = configDir;
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  await router.start('pane', { agent: 'claude' });
  const f = { router, sid: () => router.snapshot('pane').runtimeSessionId, state: () => router.snapshot('pane').state,
    send: (sessionId, text, clientMessageId = randomUUID()) => router.send('pane', sessionId, { clientMessageId, text, images: [] }, 'owner'),
    prompts: () => fs.readFileSync(path.join(dir, 'claude-trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).flatMap(row => row.prompt ?? []),
    answered: text => waitFor(() => f.state() === 'idle' && router.snapshot('pane').events.some(({ payload }) => payload.content?.text === 'Fixture reply to ' + text), 'an answer to ' + text, 10000),
    async failedMove() {
      await f.send(f.sid(), HELD);
      await waitFor(() => f.state() === 'running', 'the held turn runs');
      target = { agent: 'agy', path: 'native', model: 'N' };
      await router.reconcileLead('p', new Set(['pane']));
      await waitFor(() => router.switchState('pane').cause === 'agy_auth_required', 'the move fails');
      target = null;
    } };
  await f.send(f.sid(), 'First'); await f.answered('First');
  return f;
}

test('a message sent to the session a failed move replaced reaches the same conversation once, and no other conversation', async t => {
  const f = await pane(t), before = f.sid(), id = randomUUID();
  await f.failedMove();
  assert.notEqual(f.sid(), before, 'the stopped conversation goes on in a new session');
  assert.equal((await f.send(before, 'Continue', id)).status, 'queued');
  await f.answered('Continue');
  await f.send(before, 'Continue', id);
  await f.send(f.sid(), 'Next'); await f.answered('Next');
  assert.deepEqual(f.prompts(), ['First', HELD, 'Continue', 'Next']);
  await assert.rejects(f.send(randomUUID(), 'stray'), CHANGED);
  const restored = f.sid();
  await f.router.newConversation('pane', restored);
  for (const old of [before, restored]) await assert.rejects(f.send(old, 'late'), CHANGED);
});
