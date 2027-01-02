// The window's own Stop, over the real channels and sessions: who wraps the sessions to hear it (the scheduled jobs, the record after a crash) has to be on the way.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createSchedules } = require('../electron/features/schedules/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

for (const channel of ['native:interrupt', 'native:stop']) test(`a job waits after the window’s ${channel}, as the owner stopped the conversation`, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-window-stop-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const claude = createClaudeRuntime({ directory: path.join(root, 'state'), loadSdk: async () => fakeSdk().sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  claude.credentials.save('sk-ant-offline-window-stop-fixture');
  const told = [], project = { id: 'p', kind: 'local', terminals: [] };
  let clock = new Date('2027-01-04T08:00').getTime(), timer = null;
  const schedules = createSchedules({ folder: path.join(root, 'schedules'), store: { projects: [project], findTerminal: () => ({ project, record: {} }) }, report: assert.ifError,
    now: () => clock, rest: () => 'idle', isStopped: () => false, hasNotice: () => false, wakeLead: (_id, _owner, notice) => { told.push(notice.text); notice.taken(); },
    setTimeout: (fn, ms) => timer = { fn, unref() {} }, clearTimeout: () => { timer = null; } });
  t.after(() => schedules.dispose());
  const sessions = schedules.hearStops(createNativeSessions({ directory: path.join(root, 'native'), claude, codex: {}, emit() {},
    resolveSpec: id => ({ projectId: 'p', terminalId: id, cwd: root, env: { HOME: root } }) }));
  t.after(() => sessions.close());
  const handlers = new Map();
  sessions.register((name, fn) => handlers.set(name, fn));
  const { runtimeSessionId } = await handlers.get('native:start')('p', { agent: 'claude' });
  const answer = await schedules.request({ projectId: 'p', project }, { action: 'add', text: 'Publish.', every: { minutes: 30 } });
  assert.equal(answer.refused, undefined);
  schedules.start();
  const later = () => { clock += 31 * 60_000; timer.fn(); return told.length; };
  assert.equal(later(), 1);
  await handlers.get(channel)('p', runtimeSessionId);
  assert.equal(later(), 1);
});
