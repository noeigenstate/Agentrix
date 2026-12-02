const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');

function fixture(t, mode) {
  const lifetime = resources(t), events = [], terminals = [];
  const codex = createCodexRuntime({ resolveExecutable: async () => mode === 'absent' ? null : 'synthetic-only', spawnProcess: (_file, _args, options) => {
    return lifetime.child(spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], options));
  } });
  const claude = { facts: () => [{ name: 'key', reason: { code: 'claude.no_key' } }], usage: { summary: () => ({}) } };
  const router = createRouter({ codex, claude, settings: { get: () => ({ codexView: 'native', claudePath: 'api-only', monthlyBudgetUsd: null }) },
    resolveSpec: id => ({ projectId: 'p', terminalId: id, cwd: os.tmpdir(), env: { PATH: '', SYNTHETIC_CODEX_MODE: mode } }),
    terminal: async (spec, reason) => { terminals.push({ spec, reason }); await router.forget(spec.terminalId); }, emit: event => events.push(event) });
  lifetime.defer('close router', () => router.close());
  return { router, events, terminals };
}

test('M11: an unknown Codex version with the required methods remains native with a visible notice', async t => {
  const f = fixture(t, 'unknown-version'); await f.router.start('t', { agent: 'codex' });
  assert.equal(f.terminals.length, 0); assert.equal(f.router.usage().agents.codex.path, 'native');
  assert.match(f.events.findLast(event => event.type === 'path.changed').payload.reason, /Codex 版本未经验证/);
});

for (const mode of ['missing-steer', 'absent']) test(`M11: ${mode} fails before input with a readable reason and no terminal`, async t => {
  const f = fixture(t, mode); await assert.rejects(f.router.start('t', { agent: 'codex' }), mode === 'absent' ? /未找到 Codex/ : /app-server/);
  // The failed start leaves no session on the pane; its reason went out once, as the stream's last error.
  assert.equal(f.terminals.length, 0); assert.equal(f.router.snapshot('t'), null); assert.equal(f.router.switchState('t'), null);
  assert.equal(f.events.findLast(event => event.type === 'session.state').payload.state, 'failed');
  const event = f.events.findLast(event => event.type === 'error');
  assert.equal(event.payload.retryable, true); assert.match(event.payload.message, mode === 'absent' ? /未找到 Codex/ : /连接失败/);
  assert.equal(f.events.some(event => event.type === 'path.changed' && event.payload.selected === 'terminal'), false);
  assert.equal(f.events.some(event => event.type === 'turn.started'), false);
});
