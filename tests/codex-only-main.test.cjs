const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createSettings, validSettings } = require('../electron/features/native-session/settings.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { adapterOf, legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');

test('legacy codexView is ignored without rewriting preferences; later saves omit it and new patches reject it', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-setting-')), file = path.join(directory, 'settings.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const old = JSON.stringify({ claudePath: 'api-only', codexView: 'terminal' }); fs.writeFileSync(file, old);
  const settings = createSettings(file);
  assert.deepEqual(settings.get(), { codexAutoReset: false });
  assert.equal(fs.readFileSync(file, 'utf8'), old); assert.equal(fs.readdirSync(directory).length, 1, 'legacy preferences are not corrupt');
  assert.equal(validSettings({ codexView: 'terminal' }, true), false);
  settings.set({ codexAutoReset: false }); assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file)), 'codexView'), false);
  const retiredOnly = JSON.stringify({ codexView: 'terminal' }); fs.writeFileSync(file, retiredOnly);
  assert.deepEqual(createSettings(file).get(), { codexAutoReset: false });
  assert.equal(fs.readFileSync(file, 'utf8'), retiredOnly); assert.equal(fs.readdirSync(directory).length, 1);
});

test('startup restores a saved local conversation natively using its thread, while an SSH pane and a normal shell restore as terminals', async () => {
  for (const kind of ['local', 'ssh']) for (const agent of ['codex', 'claude']) for (const active of [true, false]) {
    const calls = [], saved = { agent, codex: active, threadId: 'same-thread', cwd: '/synthetic/subfolder' };
    const context = { adapterOf, legacyRestoreAgent, fs: { statSync: () => ({ isDirectory: () => true }) },
      store: { findTerminal: () => ({ project: { kind, path: '/synthetic' }, record: { restore: saved } }) },
      restorePlans: new Map([['t', {}]]), startupErrors: new Map(), broadcast() {}, startTerminal: id => calls.push(['terminal', id]),
      nativeSessions: { start: async (id, options) => calls.push(['app-server', id, options]) } };
    await createTerminalLifecycle(context).restoreTerminal('t');
    // An SSH pane opens as its terminal, which reopens the conversation after the look at the server's network (tests/ssh-view.test.cjs).
    if (active && kind === 'local') {
      assert.equal(calls[0][0], 'app-server'); assert.equal(calls[0][2].agent, agent); assert.equal(calls[0][2].resume, true); assert.equal(context.restorePlans.size, 0);
    } else assert.deepEqual(calls, [['terminal', 't']]);
  }
  let shell = false;
  const context = { adapterOf, legacyRestoreAgent,
    store: { findTerminal: () => ({ project: { kind: 'local' }, record: { restore: { agent: 'claude', nativeTransport: 'claude-sdk' } } }) },
    nativeSessions: null, startTerminal: () => { shell = true; }, restorePlans: new Map(), t: text => text };
  assert.throws(() => createTerminalLifecycle(context).restoreTerminal('claude'), /原生会话暂不可用|Agent SDK/);
  assert.equal(shell, false, 'Claude has no terminal to fall back to');
});

for (const [code, words] of [['codex_cli_required', '未找到 Codex'], ['unsupported_codex_version', '版本过低'], ['rpc_timeout', '连接失败']]) {
  test(`Codex ${code} gives a readable failure and the existing start action retries without a TUI`, async t => {
    let failed = true, closes = 0;
    const emitted = [];
    const router = createRouter({ claude: { facts: () => [{ name: 'key', reason: { code: 'claude.no_key' } }] }, settings: { get: () => ({}) },
      resolveSpec: id => ({ owner: 'gui', projectId: 'p', terminalId: id, agent: 'codex' }), terminal: () => assert.fail('no TUI fallback'), emit: event => emitted.push(event),
      codex: { create(spec, emit) { const stream = createEventStream(spec, emit); let state = 'stopped';
        return { snapshot: () => ({ ...stream.snapshot(), state }), async start() { if (failed) throw Object.assign(new Error(code), { code, detail: `initialize: ${code}` });
          state = 'idle'; stream.publish('session.state', { state, reason: null }); }, close() { closes++; state = 'stopped'; } }; } } });
    t.after(() => router.close());
    const error = await router.start('t', { agent: 'codex' }).then(() => assert.fail('the start must fail'), error => error);
    assert.match(error.message, new RegExp(words));
    // The runtime's diagnostic detail stays in logs: no stage name or internal code reaches the owner's sentence.
    assert.doesNotMatch(error.message, /initialize|rpc_timeout|codex_cli_required|unsupported_codex_version|原因/);
    // The failed start says why once and leaves no session on the pane: the pane goes back to its conversation.
    const last = emitted.findLast(event => event.type === 'session.state').payload;
    assert.equal(last.state, 'failed'); assert.equal(last.reason, error.message);
    assert.equal(router.snapshot('t'), null); assert.ok(closes > 0); assert.equal(router.switchState('t'), null);
    failed = false; await router.start('t', { agent: 'codex' }); assert.equal(router.snapshot('t').state, 'idle');
  });
}
