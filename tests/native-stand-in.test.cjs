// The app where its native sessions could not start: whatever asks them has a harmless answer, an update installs, and what waits for a conversation waits on.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { UpdateManager } = require('../electron/updates.cjs');
const { restartBlocker, createTurnHold, createHeldMessages } = require('../electron/app/application-ipc.cjs');
const { createCarryOn } = require('../electron/app/carry-on.cjs');

function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-stand-in-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
async function standIn() {
  const deps = { report() {}, quitting: false, store: { settings: {}, warnings: [] } };
  await assert.rejects(createNativeHost(deps).initializeNativeSessions());
  return deps.nativeSessions;
}

test('the stand-in has every method of the native sessions, and refuses what needs one', async t => {
  const provider = { facts: () => [], usage: { summary: () => ({}) }, route: () => ({}) }, nativeSessions = await standIn();
  const real = createNativeSessions({ directory: folder(t), claude: provider, codex: provider, agy: provider, emit() {}, resolveSpec() {}, remoteModels() {}, remoteCheck() {} });
  t.after(() => real.close());
  assert.deepEqual(Object.keys(real).filter(name => typeof real[name] === 'function' && typeof nativeSessions[name] !== 'function'), []);
  for (const name of ['send', 'shell', 'interrupt', 'stop', 'history']) await assert.rejects(nativeSessions[name]('p'), /暂不可用/, name);
  nativeSessions.draftChanged('p', true);
  assert.deepEqual([nativeSessions.draftPanes(), nativeSessions.atWork('p'), nativeSessions.snapshot('p')], [['p'], false, null]);
});

test('without native sessions the owner’s button installs, nothing holds an automatic install, and a kept message waits on the disk', async t => {
  const nativeSessions = await standIn(), directory = folder(t), file = path.join(directory, 'held-messages.json');
  const host = { nativeSessions, sessions: new Map(), quitting: false, store: { projects: [{ id: 'p', terminals: [] }], settings: { restoreSessions: true }, findTerminal: () => null }, report() {},
    roomHost: { hasWaitingMail: () => false, refreshRoom: async () => {} }, dialog: { anyOpen: () => false }, getEditorFile: () => null, ciWatch: { list: () => [] }, AgentCalls: { forTerminal: () => null } };
  assert.equal(restartBlocker(host), null);
  let ipc, installs = 0;
  const updater = Object.assign(new EventEmitter(), { quitAndInstall() { installs++; }, checkForUpdates: async () => ({ isUpdateAvailable: false }) });
  const manager = new UpdateManager({ updater, version: '1.0.0', onChange: state => ipc?.onStateChange(state) });
  t.after(() => manager.dispose());
  ipc = registerUpdatesIpc({ handle() {}, updateManager: manager, updateSettings() {}, openExternal() {}, getWindow() {}, dialog: {}, t: text => text, allowEditorClose: async () => true,
    liveTerminalCount: () => 0, setQuitting() {}, holdTurns: createTurnHold(host).hold });
  manager.update({ status: 'ready', version: '1.1.0' });
  assert.deepEqual([await ipc.installUpdate(), installs], [true, 1]);
  const row = [{ terminalId: 'p', threadId: 'x', command: false, message: { clientMessageId: randomUUID(), text: 'go on', images: [] } }], looks = [];
  fs.writeFileSync(file, JSON.stringify(row));
  createHeldMessages({ file, threadOf: () => 'x', has: () => true, report(error) { throw error; }, setTimer: look => { looks.push(look); } }).start(() => nativeSessions);
  looks[0]();
  assert.deepEqual([JSON.parse(fs.readFileSync(file, 'utf8')), looks.length], [row, 2]);
});

test('nothing around kept messages or carrying on is thrown at the start of the app', t => {
  const directory = folder(t), held = path.join(directory, 'held-messages.json'), carry = path.join(directory, 'carry-on.json'), reports = [], report = error => reports.push(error.message);
  const broken = () => { throw new Error('broken'); }, row = [{ terminalId: 'p', threadId: 'x', command: false, message: { clientMessageId: randomUUID(), text: 'go on' } }];
  fs.writeFileSync(held, JSON.stringify(row));
  fs.writeFileSync(carry, JSON.stringify({ projectId: 'p', terminalId: 'p', threadId: 'x', version: '1.0.0' }));
  const messages = createHeldMessages({ file: held, threadOf: () => 'x', has: () => true, report, setTimer() {} });
  messages.returnUnopened(() => false, broken);
  messages.start(() => ({ takesKept: broken }));
  createCarryOn({ host: { nativeSessions: { keptFor: broken } }, file: carry, version: '1.1.0', report }).start();
  assert.deepEqual([reports, JSON.parse(fs.readFileSync(held, 'utf8'))], [['broken', 'broken', 'broken'], row]);
});
