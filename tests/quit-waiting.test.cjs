// What the owner sent and no CLI has taken as the app ends: on the disk before the CLIs end, and among the unsent messages of its conversation at the next start, never sent by itself.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTypedDrafts, createHeldMessages, createTurnHold } = require('../electron/app/application-ipc.cjs');
const { createCarryOn } = require('../electron/app/carry-on.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const PICTURE = 'data:image/png;base64,iVBORw0KGgo=';
function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-quit-waiting-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const settle = async () => { for (let step = 0; step < 100; step++) await Promise.resolve(); };

// One start of the app with a Codex conversation in panes p and q, whose turn runs until the test ends it: what is sent meanwhile is queued. app.gate: what a change of mode waits for.
async function start(t, directory) {
  const app = { sent: [], clis: new Map(), reports: [], looks: [], ids: new Map() }, file = path.join(directory, 'held-messages.json');
  const provider = { facts: () => [], apiState: () => ({ status: 'ready', reason: null }), route: () => ({ billing: 'api', refusal: null }), usage: { summary: () => ({}) }, create(spec, emit) {
    const stream = createEventStream(spec, emit, Date.now), thread = `thread-${spec.terminalId}`, queue = [];
    let turn = null;
    const open = async () => { stream.provider(thread); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: thread }; };
    const cli = { start: open, resume: open, status: () => ({ state: turn ? 'running' : 'idle', requests: [] }), snapshot: () => stream.snapshot(),
      async close() {}, async applyMode() { await app.gate?.promise; },
      canContinueInterrupted: async () => true,
      async send({ clientMessageId, text }) {
        if (turn) { queue.push([clientMessageId, text]); stream.publish('input.receipt', { clientMessageId, status: 'queued' }); return { clientMessageId, status: 'queued' }; }
        app.sent.push(text); stream.turn(turn = randomUUID()); stream.publish('turn.started', { clientMessageId }); stream.publish('session.state', { state: 'running', reason: null });
        return { clientMessageId, status: 'consumed' };
      },
      take() { for (const [clientMessageId, text] of queue.splice(0)) { app.sent.push(text); stream.publish('input.receipt', { clientMessageId, status: 'consumed' }); } } };
    app.clis.set(spec.terminalId, cli); app.ids.set(spec.terminalId, spec.runtimeSessionId);
    return cli;
  } };
  const report = error => app.reports.push(error.code ?? error.message);
  app.held = createHeldMessages({ file, threadOf: id => `thread-${id}`, has: () => true, report, setTimer: look => { app.looks.push(look); } });
  app.drafts = createTypedDrafts({ file: path.join(directory, 'typed-drafts.json'), has: () => true, report });
  app.held.returnUnopened(() => true, app.drafts.giveBack);
  app.held.readStanding(app.drafts.stands);
  app.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit() {}, heldMessages: app.held,
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: '/repo', runtimeSessionId: randomUUID() }) });
  t.after(() => app.router.close());
  for (const id of ['p', 'q']) await app.router.start(id, { agent: 'codex', resume: true });
  app.say = (text, { id = 'p', images = [], messageId = randomUUID() } = {}) => app.router.send(id, app.ids.get(id), { clientMessageId: messageId, text, images }, 'owner').catch(() => {});
  app.rows = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).map(({ terminalId, unsent = false, message }) => [terminalId, message.text, unsent]) : [];
  app.unsent = () => app.drafts.all().kept.flatMap(([id, { returned = [] }]) => returned.map(({ text, pictures, missing }) => [id, text, pictures?.map(({ data }) => data) ?? [], missing ?? 0]));
  app.deliver = async () => { app.held.start(() => app.router); await settle(); };
  // A turn runs in both, "queued" waits in the CLI of p, and "held" and a command in the app, for a change that does not end.
  app.wait = async () => {
    await app.say('work'); await app.say('work', { id: 'q' });
    await app.say('queued', { images: [PICTURE] });
    app.gate = Promise.withResolvers();
    void app.router.applyMode('q'); await settle();
    void app.say('held', { id: 'q' }); await settle();
    app.sent.length = 0;
  };
  return app;
}
const breakDisk = (t, directory) => t.mock.method(fs, 'renameSync', (from, to) => { if (path.dirname(to) === directory) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });

test('what waits as the app quits is among the unsent ones of its conversation at the next start, with its pictures, and is never sent by itself', async t => {
  const directory = folder(t), app = await start(t, directory);
  await app.wait();
  await app.router.close();
  assert.deepEqual(app.rows(), [['p', 'queued', true], ['q', 'held', true]]);
  for (let again = 0; again < 2; again++) {
    const next = await start(t, directory);
    await next.deliver();
    assert.deepEqual([next.unsent(), next.sent, next.rows()], [[['p', 'queued', [PICTURE], 0], ['q', 'held', [], 0]], [], []]);
    await next.router.close();
  }
});

test('a message the CLI takes before the app is gone is not kept, whatever was written before the question', async t => {
  const directory = folder(t), app = await start(t, directory);
  await app.wait();
  const waiting = app.router.leaveWaiting();
  assert.deepEqual([waiting.count, waiting.saved, app.router.waitingCount(), app.rows().length], [2, true, 2, 2]);
  app.clis.get('p').take();
  await app.router.close();
  assert.deepEqual(app.rows(), [['q', 'held', true]]);
  const stays = await start(t, folder(t));
  await stays.wait();
  stays.router.leaveWaiting().release();
  assert.deepEqual(stays.rows(), []);
  stays.clis.get('p').take(); stays.gate.resolve();
  await waitFor(() => { stays.clis.get('q').take(); return stays.sent.length > 1; }, 'both go out');
  assert.deepEqual(stays.sent, ['queued', 'held'], 'each goes out once');
});

for (const asked of [false, true]) test(`${asked ? '“Update now” is a quit: all of it stands as not sent' : 'the automatic update still sends what no CLI had, and only that'}`, async t => {
  const directory = folder(t), app = await start(t, directory);
  await app.wait();
  createTurnHold({ nativeSessions: app.router }).hold(asked ? { asked } : undefined);
  void app.say('since', { id: 'q' }); await settle();
  await app.router.close();
  const next = await start(t, directory), stands = [['p', 'queued', [PICTURE], 0], ...asked ? [['q', 'held', [], 0], ['q', 'since', [], 0]] : []];
  assert.deepEqual(next.unsent(), stands);
  await next.deliver();
  assert.deepEqual([next.sent, next.rows()], [asked ? [] : ['held'], []]);
  if (asked) return;
  next.clis.get('q').take();
  assert.deepEqual(next.sent, ['held', 'since']);
});

test('what an update left and this start could not send yet stands as not sent after a quit', async t => {
  const directory = folder(t), row = { terminalId: 'p', threadId: 'thread-p', command: false, message: { clientMessageId: randomUUID(), text: 'late', images: [] } };
  fs.writeFileSync(path.join(directory, 'held-messages.json'), JSON.stringify([row]));
  const app = await start(t, directory);
  app.router.leaveWaiting().release();
  assert.deepEqual(app.rows(), [['p', 'late', false]], 'an app that stays still sends it');
  await app.router.close();
  assert.deepEqual((await start(t, directory)).unsent(), [['p', 'late', [], 0]]);
});

test('a message its CLI refuses after it was written is still there once, whoever asked for the update', async t => {
  for (const asked of [false, true]) {
    const directory = folder(t), app = await start(t, directory), refuse = Promise.withResolvers();
    app.clis.get('p').send = async ({ clientMessageId }) => { await refuse.promise; return { clientMessageId, status: 'rejected' }; };
    app.gate = Promise.withResolvers();
    void app.say('early'); await settle();
    app.router.pauseTurns({ asked }); void app.router.applyMode('p'); await settle();
    refuse.resolve(); await settle();
    await app.router.close();
    assert.deepEqual(app.rows(), [['p', 'early', asked]]);
  }
});

test('a disk that takes nothing is told before the quit, stops “Update now”, and doubles nothing', async t => {
  const directory = folder(t), app = await start(t, directory);
  await app.wait();
  const broken = breakDisk(t, directory), waiting = app.router.leaveWaiting();
  assert.deepEqual([waiting.count, waiting.saved, app.rows()], [2, false, []]);
  waiting.release();
  assert.throws(() => app.router.pauseTurns({ asked: true }), { code: 'ENOSPC' });
  broken.mock.restore();
  // Its rows cannot be taken off again as the install is given up: they are out of this app's hands all the same.
  const resume = app.router.pauseTurns({ asked: true }), locked = t.mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); });
  resume(); locked.mock.restore();
  app.clis.get('p').take(); app.gate.resolve();
  await waitFor(() => { app.clis.get('q').take(); return app.sent.length > 1; }, 'both go out');
  assert.deepEqual([app.sent, app.rows().length], [['queued', 'held'], 2]);
  await app.deliver(); await app.router.close();
  assert.deepEqual([app.sent, app.rows()], [['queued', 'held'], []]);
});

test('the pictures of a quit take a bounded room; the words stay whole and say how many are missing', async t => {
  const directory = folder(t), app = await start(t, directory), large = 'data:image/png;base64,' + 'A'.repeat(9_000_000);
  await app.say('work');
  await app.say('many', { images: [large, large, large, large] });
  await app.router.close();
  assert.ok(fs.statSync(path.join(directory, 'held-messages.json')).size < 33_000_000);
  const [[, text, pictures, missing]] = (await start(t, directory)).unsent();
  assert.deepEqual([text, pictures.length, missing], ['many', 3, 1]);
});

test('while a message stands as not sent its conversation is not told to go on, after any start; once the owner has seen to it, it is', async t => {
  const directory = folder(t), first = await start(t, directory);
  await first.wait(); await first.router.close();
  await (await start(t, directory)).router.close();
  const app = await start(t, directory), goOn = () => app.router.continueInterrupted('p', app.ids.get('p'), () => {});
  await goOn();
  assert.deepEqual([app.router.standsUnsent('p'), app.sent], [true, []]);
  app.drafts.keep('p', null);
  await goOn();
  assert.deepEqual([app.router.standsUnsent('p'), app.sent], [false, ['继续']]);
});

test('the notice after an update is not told where a message stands as not sent', async t => {
  for (const stands of [true, false]) {
    const file = path.join(folder(t), 'carry-on.json'), told = [], looks = [], sessions = new Map([['p', { terminalId: 'p', nativeStructured: true, cliActive: true }]]);
    fs.writeFileSync(file, JSON.stringify({ projectId: 'x', terminalId: 'p', threadId: 'thread', version: '1.0.0' }));
    assert.ok(ownerDecisionsOf(sessions));
    const nativeSessions = { keptFor: () => false, standsUnsent: () => stands, providerSessionId: () => 'thread', snapshot: () => ({ events: [] }), atWork: () => false, isOwnerStopped: () => false,
      send: async (_id, _session, { text }) => { told.push(text); return { status: 'consumed' }; } };
    createCarryOn({ host: { sessions, nativeSessions, store: { findTerminal: () => ({ project: { id: 'x', completionArmed: true }, record: { restore: { threadId: 'thread' } } }) } }, file, version: '1.1.0', argv: [], report: assert.fail,
      setTimer: look => { looks.push(look); }, clearTimer() {} }).start();
    await looks[0]();
    assert.deepEqual([told.length, fs.existsSync(file)], [stands ? 0 : 1, false]);
  }
});

test('the page keeps a message that came back as it is, as long as one can be, over any number of starts and in the box too', async t => {
  const file = path.join(folder(t), 'typed-drafts.json'), text = 'x'.repeat(262_144);
  createTypedDrafts({ file, has: () => true, report: assert.fail }).giveBack({ terminalId: 'p', command: true, message: { clientMessageId: 'long', text } });
  const open = async () => {
    const main = createTypedDrafts({ file, has: () => true, report: assert.fail }), held = new Map(), answer = Promise.resolve({ ok: true, value: structuredClone(main.all()) });
    const sessionStorage = { getItem: key => held.get(key) ?? null, setItem: (key, value) => { held.set(key, value); }, removeItem: key => { held.delete(key); } };
    const window = Object.assign(new EventTarget(), { sessionStorage,
      agentrix: { nativeSession: { typedDrafts: () => answer, keepTyped: (...args) => main.keep(...structuredClone(args)) } } });
    stubGlobals(t, { window });
    const hooks = { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
    const store = { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null };
    const page = rendererLoader({ react: hooks, './native-store.ts': store }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/native-session/draft-handoff.ts');
    page.useHandoff('p', null, null);
    await answer; page.placeTyped('p', []);
    return { main, page, texts: () => { const { box, unsent } = page.draftsOf('p'); return [box, ...unsent].map(draft => draft.text.length); } };
  };
  const first = await open();
  first.page.setAside('p', [{ ...first.page.blankDraft(), text: 'another', kept: true }]);
  const second = await open();
  assert.deepEqual([second.texts(), second.main.stands('p')], [[0, 262_145, 7], true]);
  second.page.takeUnsent('p', 'long');
  assert.deepEqual([(await open()).texts(), second.main.stands('p')], [[262_145, 7], false]);
});
