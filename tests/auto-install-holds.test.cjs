// From the last look of an automatic install until the app closes, or stays after all, no turn begins and nothing sent is lost; and what holds an install for no reason.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { UpdateManager } = require('../electron/updates.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const { createAutoInstall } = require('../electron/features/updates/auto-install.cjs');
const { restartBlocker, laterRestartBlocker, createTurnHold, createTypedDrafts, createHeldMessages } = require('../electron/app/application-ipc.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

async function until(done) {
  for (let step = 0; step < 1000 && !done(); step++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.ok(done(), String(done));
}
function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-install-holds-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
class NsisUpdater extends EventEmitter {
  constructor(app) { super(); this.app = app; this.installerPath = __filename; this.quitAndInstallCalled = false; }
  async spawnLog() {}
  quitAndInstall() { this.quitAndInstallCalled = true; void this.spawnLog('setup.exe', []).then(() => this.app.quit(), error => this.emit('error', error)); }
  async checkForUpdates() { return { isUpdateAvailable: false }; }
}

// One start of the app with a conversation in pane p. thread: the number its CLI has for it, null while nobody wrote. gates: what its CLI is slow at, until the test lets it go on.
async function start(t, directory, thread = 'thread', gates = {}) {
  const app = { sent: [], commands: [], flushed: 0, quits: 0, looks: [], on: true, launch: Promise.withResolvers() };
  const provider = { facts: () => [], apiState: () => ({ status: 'ready', reason: null }), route: () => ({ billing: 'api', refusal: null }), usage: { summary: () => ({}) }, create(spec, emit) {
    app.runtime = spec.runtimeSessionId;
    let parked = !!gates.wake;
    const stream = createEventStream(spec, emit, Date.now), open = async () => { await gates.open?.promise; stream.provider(thread); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: thread }; };
    return { start: open, resume: open, status: () => ({ state: 'idle', requests: [] }), snapshot: () => stream.snapshot(), async close() {},
      get parked() { return parked; }, async wake() { await gates.wake.promise; parked = false; }, async applyMode() { await gates.mode?.promise; },
      async send({ clientMessageId, text }) { if (await gates.refuse?.promise) return { clientMessageId, status: 'rejected' }; app.sent.push(text); return { clientMessageId, status: 'consumed' }; }, async shell(_id, command) { app.commands.push(command); return {}; } };
  } };
  const file = path.join(directory, 'held-messages.json'), restore = { terminal: !!thread, threadId: thread ?? undefined };
  const held = app.held = createHeldMessages({ file, threadOf: () => thread, has: id => id === 'p', report: error => { throw error; }, setTimer: look => { app.looks.push(look); } });
  const router = app.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit() {}, heldMessages: held, settleLeadSwitch: () => { app.flushed++; },
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: '/repo', runtimeSessionId: randomUUID() }) });
  t.after(() => router.close());
  app.started = router.start('p', { agent: 'claude', resume: !!thread });
  if (gates.open) { app.started.catch(() => {}); await until(() => app.runtime); } else await app.started;
  const session = { terminalId: 'p', status: 'running', nativeStructured: true, cliActive: true, codexActivity: 'complete' };
  const host = app.host = { report() {}, nativeSessions: router, sessions: new Map([['p', session]]), quitting: false, roomHost: { hasWaitingMail: () => false, refreshRoom: async () => { app.refreshed = true; } },
    store: { projects: [{ id: 'p', terminals: [] }], settings: { restoreSessions: true }, findTerminal: () => ({ record: { restore } }) }, ciWatch: { list: () => [] }, dialog: { anyOpen: () => false },
    getEditorFile: () => null, AgentCalls: { forTerminal: () => null }, endingNotes: async () => [], openRoles: async () => 0, draftsFile: path.join(directory, 'typed-drafts.json'),
    window: { webContents: { executeJavaScript: async () => ({ open: false, dictating: false, words: app.words ?? [] }) } } };
  host.typedDrafts = createTypedDrafts({ file: host.draftsFile, has: () => true, report() {} });
  app.turnHold = createTurnHold(host);
  let ipc, auto, now = 0, look = null;
  const handlers = new Map();
  const updater = new NsisUpdater({ quit: () => { app.quits++; } });
  const manager = app.manager = new UpdateManager({ updater, version: '1.0.0', autoUpdate: true, startOutside: () => { app.asked = true; return app.launch.promise; },
    onChange: state => { ipc?.onStateChange(state); auto?.stateChanged(); if (state.restarting) handlers.get('updates:restart-cover')(); } });
  t.after(() => manager.dispose());
  ipc = registerUpdatesIpc({ handle: (name, fn) => handlers.set(name, fn), coverMs: 3000, updateManager: manager,
    updateSettings() {}, openExternal() {}, getWindow() {}, dialog: {}, t: text => text, allowEditorClose: async () => true,
    liveTerminalCount: () => 0, setQuitting: value => { host.quitting = value; }, holdTurns: app.turnHold.hold });
  auto = app.auto = createAutoInstall({ app: new EventEmitter(), file: path.join(directory, 'auto-install.json'), argv: [], updateManager: manager, updatesIpc: ipc, enabled: () => app.on, inUse: () => false,
    blocker: () => restartBlocker(host), laterBlocker: () => laterRestartBlocker(host), windowPlace: () => null, report() {}, now: () => now, setTimer: run => { look = run; return {}; }, clearTimer() {} });
  app.install = ipc.installUpdate;
  app.second = () => { const run = look; look = null; if (run) { now += 1000; run(); } };
  app.idle = () => { now += 10 * 60_000; look?.(); };
  app.write = (text, source = 'owner') => router.send('p', app.runtime, { clientMessageId: randomUUID(), text, images: [] }, source);
  app.kept = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).map(({ message }) => message.text) : [];
  app.deliver = () => held.start(() => router);
  return app;
}
const launching = async app => { app.manager.update({ status: 'ready', version: '1.1.0' }); await until(() => { app.second(); return app.asked; }); };

test('what is sent while the installer starts begins no turn, and goes out once after the reopen', async t => {
  const directory = folder(t), app = await start(t, directory);
  await launching(app);
  const message = app.write('go on'), command = app.router.shell('p', app.runtime, randomUUID(), 'ls').catch(error => error);
  assert.equal((await app.write('a notice', 'system')).status, 'rejected');
  assert.deepEqual([app.sent, app.commands, app.kept()], [[], [], ['go on', 'ls']]);
  app.launch.resolve(true); await until(() => app.quits === 1);
  await app.router.close();
  assert.equal((await message).status, 'rejected'); await command;
  assert.deepEqual([app.sent, app.commands, app.kept()], [[], [], ['go on', 'ls']]);
  const next = await start(t, directory);
  next.deliver(); await until(() => next.sent.length && next.commands.length);
  assert.deepEqual([next.sent, next.commands, next.kept(), next.looks.length], [['go on'], ['ls'], [], 0]);
});

// What still waits in the app when the owner's button is pressed, and what holds it there.
const settle = async () => { for (let step = 0; step < 100; step++) await Promise.resolve(); };
const waiting = { 'the conversation opens': ['open'], 'its CLI is woken': ['wake', 'ls'], 'its mode changes': ['mode'] };
for (const [why, [gate, command]] of Object.entries(waiting)) for (const givenUp of [false, true]) {
  test(`a message sent as ${why} is on the disk once turns are held, and goes out once ${givenUp ? 'as the install is given up' : 'after the reopen'}`, async t => {
    const directory = folder(t), gates = { [gate]: Promise.withResolvers() }, app = await start(t, directory, 'thread', gates), all = ['one', ...command ? [command] : [], 'two'];
    if (gate === 'mode') void app.router.applyMode('p');
    const sending = [app.write('one'), ...command ? [app.router.shell('p', app.runtime, randomUUID(), command)] : [], app.write('two')];
    const settled = Promise.allSettled(sending);
    await settle();
    assert.deepEqual([app.sent, app.kept()], [[], []]);
    const release = app.turnHold.hold();
    assert.deepEqual(app.kept(), all);
    gates[gate].resolve(); if (gate === 'open') await app.started;
    await settle();
    assert.deepEqual([app.sent, app.commands, app.kept()], [[], [], all]);
    if (givenUp) release(); else await app.router.close();
    await settled;
    const last = givenUp ? app : await start(t, directory);
    if (!givenUp) { assert.deepEqual([app.sent, app.commands], [[], []]); last.deliver(); await until(() => last.sent.length === 2); }
    assert.deepEqual([last.sent, last.commands, last.kept()], [['one', 'two'], command ? [command] : [], []]);
  });
}

test('a message its session refuses as turns are held is kept before those sent after it; one the owner takes back is not', async t => {
  const refuse = Promise.withResolvers(), app = await start(t, folder(t), 'thread', { refuse });
  void app.write('early'); await settle();
  app.turnHold.hold();
  const id = randomUUID(), late = app.router.send('p', app.runtime, { clientMessageId: id, text: 'late', images: [] }, 'owner');
  assert.deepEqual(app.kept(), ['late']);
  refuse.resolve(true); await until(() => app.kept().length === 2);
  assert.deepEqual(app.kept(), ['early', 'late']);
  assert.deepEqual(app.router.interrupt('p', app.runtime, { takeBack: id }), { takenBack: true });
  assert.deepEqual([(await late).status, app.kept()], ['rejected', ['early']]);
});

test('where the disk does not take what waits, the install fails and everything goes on', async t => {
  const directory = folder(t), open = Promise.withResolvers(), app = await start(t, directory, 'thread', { open });
  const message = app.write('go on');
  fs.mkdirSync(path.join(directory, 'held-messages.json'));
  app.manager.update({ status: 'ready', version: '1.1.0' });
  await assert.rejects(app.install());
  assert.deepEqual([app.asked, app.host.quitting], [undefined, false]);
  open.resolve();
  assert.deepEqual([(await message).status, app.sent], ['consumed', ['go on']]);
});

test('a kept message whose conversation does not open by itself is among the unsent ones of its box, whole, and is not sent as well', async t => {
  const directory = folder(t), first = await start(t, directory, null), image = 'data:image/png;base64,iVBORw0KGgo=';
  first.turnHold.hold();
  void first.router.send('p', first.runtime, { clientMessageId: randomUUID(), text: 'my first request', images: [image] }, 'owner').catch(() => {});
  void first.router.shell('p', first.runtime, randomUUID(), 'ls').catch(() => {});
  await first.router.close();
  const next = await start(t, directory), { typedDrafts } = next.host, shown = () => typedDrafts.all().kept.flatMap(([id, { returned = [] }]) => returned.map(draft => [id, draft.text, draft.pictures?.map(({ data }) => data)]));
  next.held.returnUnopened(() => true, typedDrafts.giveBack);
  assert.deepEqual([shown(), next.kept()], [[['p', 'my first request', [image]], ['p', '!ls', undefined]], []]);
  next.deliver(); await settle();
  assert.deepEqual([next.sent, next.commands], [[], []]);
  // One with a conversation goes there where this start opens it, and to the box where it does not; a full box takes none.
  next.turnHold.hold(); void next.write('second').catch(() => {}); await next.router.close();
  const third = await start(t, directory), box = third.host.typedDrafts, one = { text: 'x', quote: null };
  third.held.returnUnopened(() => true, box.giveBack);
  assert.deepEqual(third.kept(), ['second']);
  const full = { ...one, revision: 1, returned: Array.from({ length: 10 }, () => ({ ...one, id: randomUUID() })) };
  box.keep('p', full); third.held.returnUnopened(() => false, box.giveBack);
  assert.deepEqual([third.kept(), box.all().kept[0][1].returned.length], [['second'], 10]);
  box.keep('p', { ...one, revision: 2 }); third.held.returnUnopened(() => false, box.giveBack);
  assert.deepEqual([third.kept(), box.all().kept[0][1].text, box.all().kept[0][1].returned[0].text], [[], 'x', 'second']);
});

test('an install that is given up lets everything go on at once, and only once', async t => {
  for (const giveUp of [app => app.launch.reject(new Error('refused')), async app => { app.launch.resolve(true); await until(() => app.quits); app.idle(); }]) {
    const app = await start(t, folder(t));
    await launching(app);
    const message = app.write('go on');
    assert.deepEqual([app.sent, app.kept()], [[], ['go on']]);
    const flushed = app.flushed;
    await giveUp(app);
    assert.equal((await message).status, 'consumed');
    await until(() => app.flushed > flushed);
    assert.deepEqual([app.sent, app.kept(), app.refreshed, app.host.quitting], [['go on'], [], true, false]);
  }
});

test('a message waits for its pane, is returned in another conversation, and goes with a pane that is gone', async t => {
  const directory = folder(t), file = path.join(directory, 'held-messages.json'), row = (terminalId, threadId, text) => ({ terminalId, threadId, command: false, message: { clientMessageId: randomUUID(), text, images: [] } });
  fs.writeFileSync(file, JSON.stringify([row('p', 'other', 'elsewhere'), row('gone', 'x', 'nobody')]));
  const app = await start(t, directory), takes = app.router.takesKept;
  app.router.takesKept = () => false;
  app.deliver();
  assert.deepEqual([app.kept(), app.looks.length], [['elsewhere'], 1]);
  app.router.takesKept = takes; app.looks[0]();
  await until(() => app.router.snapshot('p').events.some(({ payload }) => payload.content?.unsent && payload.content.text === 'elsewhere'));
  assert.deepEqual([app.sent, app.kept()], [[], []]);
});

test('the setting switched off while the installer starts does not call back an install that ends the app anyway', async t => {
  const app = await start(t, folder(t));
  await launching(app);
  app.on = false; app.auto.settingsChanged();
  void app.write('go on').catch(() => {});
  app.launch.resolve(true); await until(() => app.quits);
  assert.deepEqual([app.quits, app.sent, app.kept()], [1, [], ['go on']]);
});

test('mail for a member waits on the disk while turns are held, and starts it afterwards', async t => {
  const app = await start(t, folder(t)), launched = [], team = { roles: [{ id: 'dev', name: 'Dev', agent: 'claude', access: 'read', presence: { state: 'online' } }] };
  const room = () => ({ project: { id: 'p', kind: 'local' }, terminalId: 'p', segmentId: 's', conductor: true, leadSeat: 'lead', runs: [], ...app.turnHold.seen(team) });
  const mail = createRoomSend({ scope: room, record: async () => true, launch: async () => { launched.push('dev'); return { runId: 'run' }; }, pendingDirectory: folder(t), scheduleTimer: () => ({}), report() {} });
  t.after(() => mail.dispose());
  const release = app.turnHold.hold(), send = () => mail.send('p', 'p', { text: 'hello', targets: [{ seat: 'dev' }] });
  assert.equal((await send()).deliveries[0].status, 'waiting');
  assert.deepEqual([launched, mail.hasWaitingMail('p')], [[], true]);
  release();
  assert.equal((await send()).deliveries[0].status, 'started');
});

test('a conversation nobody wrote in does not hold an install, also with reopening off; one with a message does', async t => {
  const app = await start(t, folder(t), null);
  assert.equal(restartBlocker(app.host), null);
  app.host.store.settings.restoreSessions = false;
  assert.equal(restartBlocker(app.host), null);
  app.host.store.settings.restoreSessions = true;
  await app.write('hello');
  assert.equal(restartBlocker(app.host), 'conversation');
});

test('an empty or damaged record of unsent words is nothing kept: it is set aside, and holds only while words stand unsaved', async t => {
  for (const damage of ['', '[["a",', '{}', '[["p",null]]']) {
    const directory = folder(t);
    fs.writeFileSync(path.join(directory, 'typed-drafts.json'), damage);
    const app = await start(t, directory);
    app.words = ['unsaved'];
    assert.equal(await laterRestartBlocker(app.host), 'draft', damage);
    app.words = [];
    assert.equal(await laterRestartBlocker(app.host), null, damage);
    if (damage !== '[["p",null]]') assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.corrupt')).map(name => fs.readFileSync(path.join(directory, name), 'utf8')), [damage]);
  }
});
