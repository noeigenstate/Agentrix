const { registerAgentLaunch } = require('../electron/app/application-ipc.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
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
  assert.deepEqual(settings.get(), { claudePath: 'api-only', codexAutoReset: false });
  assert.equal(fs.readFileSync(file, 'utf8'), old); assert.equal(fs.readdirSync(directory).length, 1, 'legacy preferences are not corrupt');
  assert.equal(validSettings({ codexView: 'terminal' }, true), false);
  settings.set({ claudePath: 'api-only' }); assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(file)), 'codexView'), false);
  const retiredOnly = JSON.stringify({ codexView: 'terminal' }); fs.writeFileSync(file, retiredOnly);
  assert.deepEqual(createSettings(file).get(), { claudePath: 'api-then-terminal', codexAutoReset: false });
  assert.equal(fs.readFileSync(file, 'utf8'), retiredOnly); assert.equal(fs.readdirSync(directory).length, 1);
});

test('startup restores a legacy local and SSH Codex using its thread while normal shells stay terminals', async () => {
  for (const kind of ['local', 'ssh']) for (const agent of ['codex', 'claude']) for (const active of [true, false]) {
    const calls = [], saved = { agent, codex: active, threadId: 'same-thread', cwd: '/synthetic/subfolder' };
    const context = { adapterOf, legacyRestoreAgent, fs: { statSync: () => ({ isDirectory: () => true }) },
      store: { findTerminal: () => ({ project: { kind, path: '/synthetic' }, record: { restore: saved } }) },
      restorePlans: new Map([['t', {}]]), startupErrors: new Map(), broadcast() {}, startTerminal: id => calls.push(['terminal', id]),
      nativeSessions: { start: async (id, options) => calls.push(['app-server', id, options]) } };
    await createTerminalLifecycle(context).restoreTerminal('t');
    if (agent === 'codex' && active) {
      assert.equal(calls[0][0], 'app-server'); assert.equal(calls[0][2].resume, true); assert.equal(context.restorePlans.size, 0);
    } else assert.equal(calls[0][0], 'terminal');
  }
  let shell = false;
  const context = { adapterOf, legacyRestoreAgent,
    store: { findTerminal: () => ({ project: { kind: 'local' }, record: { restore: { agent: 'claude', nativeTransport: 'claude-sdk' } } }) },
    nativeSessions: null, startTerminal: () => { shell = true; }, restorePlans: new Map() };
  createTerminalLifecycle(context).restoreTerminal('claude'); assert.equal(shell, true, 'an unavailable native composition keeps Claude terminal recovery');
});

test('the launcher sends every local and SSH Codex mode to app-server', async () => {
  const handlers = new Map(), calls = [], saved = {};
  let kind = 'local';
  const context = { adapterOf: require('../electron/features/cli-adapters/registry.cjs').adapterOf, handle: (name, value) => handlers.set(name, value), findProject: () => ({ kind }), launchPlans: new Map(), restorePlans: new Map(),
    nativeSessions: { start: async (id, options) => calls.push([id, options]), history: async () => ({ codex: { id: 'same-thread' } }) }, folderOf: () => '/synthetic', folderHistory: async () => ({ codex: { id: 'same-thread' } }),
    store: { findTerminal: () => ({ record: { restore: saved } }), setRestore: (_id, value) => Object.assign(saved, value) }, broadcast() {}, startTerminal: () => assert.fail('no local Codex TUI') };
  registerAgentLaunch(context, context.handle);
  for (const mode of ['new', 'continue']) await handlers.get('agent:launch')('t', 'codex', mode);
  assert.equal(calls.length, 2); assert.equal(calls[1][1].resume, true);
  // Folder lookup and same-thread persistence belong to router.start (r13-history.test.cjs).
  await assert.rejects(handlers.get('agent:launch')('t', 'codex', 'native'), /Unsupported agent session mode/);
  kind = 'ssh'; await handlers.get('agent:launch')('t', 'codex', 'new');
  assert.equal(calls.at(-1)[1].agent, 'codex');
  delete saved.threadId; context.folderHistory = () => assert.fail('SSH must not read local history');
  await handlers.get('agent:launch')('t', 'codex', 'continue');
  assert.equal(calls.at(-1)[1].resume, true);
  // Claude Code of an SSH project starts in its remote terminal and continues by its own record, never this computer's.
  const started = []; context.startTerminal = (id, agent) => started.push([id, agent]);
  await handlers.get('agent:launch')('t', 'claude', 'continue');
  assert.deepEqual(started, [['t', true]]);
  assert.deepEqual({ ...context.launchPlans.get('t') }, { agent: 'claude', command: 'claude --continue\r', threadId: null });
  assert.equal(calls.length, 4, 'no native session starts for Claude Code on another computer');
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
