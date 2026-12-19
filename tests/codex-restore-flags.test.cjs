const { test, resources, removeTree } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle, restoreTerminals } = require('../electron/app/terminal-lifecycle.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');

test('a failed Codex resume is scheduled again from disk, but an owner stop clears both restore flags', async t => {
  const lifetime = resources(t), cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-restore-'));
  lifetime.defer('remove workspace', () => removeTree(cwd));
  const file = path.join(cwd, 'workspace.json'), store = new WorkspaceStore(file);
  const { project: { id } } = store.add(cwd), threadId = randomUUID();
  store.setRestore(id, { terminal: true, codex: true, agent: 'codex', nativeTransport: 'codex-app-server', threadId });
  const spec = { owner: 'gui', agent: 'codex', projectId: id, terminalId: id, cwd, providerSessionId: threadId,
    env: { SYNTHETIC_CODEX_MODE: 'missing-steer', CODEX_HOME: cwd } };
  const codex = createCodexRuntime({ resolveExecutable: () => process.execPath,
    spawnProcess: (bin, _args, options) => lifetime.child(spawn(bin, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], options)) });
  const log = [];
  const deps = { store, nativeSpecs: new Map([[id, spec]]), nativeSpec: () => spec, sessions: new Map(), claudeRuntime: {}, diagnosticLog: { record: entry => log.push(entry) },
    ...require('../electron/features/cli-adapters/registry.cjs'), ...require('../electron/prompt-queue.cjs'), ...require('../electron/completion-work.cjs'),
    routing: { endSession() {} }, ActionLog: class {}, ConversationLog: class {}, AgentCalls: { forTerminal() {} },
    startupErrors: new Map(), restorePlans: new Map(), createNativeUsage: () => ({ apply() {} }), bindDispatchInbox() {}, scheduleState() {}, broadcast() {}, send() {} };
  Object.assign(deps, createShellEvents(deps), createTerminalLifecycle(deps));
  deps.nativeSessions = createRouter({ ...createNativeHost(deps).nativeRouterOptions(null, codex), settings: { get: () => ({}) } });
  lifetime.defer('close router', () => deps.nativeSessions.close());
  await deps.restoreTerminal(id);
  assert.ok(deps.startupErrors.has(id));
  assert.match(log.find(e => e.event === 'startup_failed')?.stderr, /capability_probe: unsupported_codex_capabilities, turn\/steer rpc_-32601/);
  store.flushRestore();
  const reopened = new WorkspaceStore(file), saved = reopened.findTerminal(id).record.restore, scheduled = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  restoreTerminals({ ...deps, store: reopened, isQuitting: () => false, startTerminal: key => scheduled.push(key) });
  t.mock.timers.runAll();
  t.mock.timers.reset();
  assert.deepEqual([saved.terminal, saved.codex, saved.threadId, scheduled], [true, true, threadId, [id]]);

  spec.env.SYNTHETIC_CODEX_MODE = 'normal';
  deps.nativeSpecs.set(id, spec);
  const opened = await deps.restoreTerminal(id);
  await deps.nativeSessions.stop(id, opened.runtimeSessionId);
  store.flushRestore();
  const stopped = new WorkspaceStore(file).findTerminal(id).record.restore;
  assert.deepEqual([stopped.terminal, stopped.codex, stopped.threadId], [false, false, threadId]);
});
