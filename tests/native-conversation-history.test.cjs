// Going back to an earlier conversation: which ones are this pane's lead's own, and a switch that keeps the present one until the other is ready.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const BUSY = { ok: false, code: 'history_busy' }, GONE = { ok: false, code: 'history_gone' }, FAILED = { ok: false, code: 'history_failed' };
const row = (id, at = 1) => ({ id, title: `about ${id}`, at });

// A pane whose lead had conversations a and b, and a third of another folder, and is now in `now`. `pages`: what the CLI lists, page by page.
async function open(t, { kind = 'local', pages = [[row('now', 9), row('member', 8), row('b', 7)], [row('stranger', 6), row('a', 5)]], options = {} } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'earlier-')), folder = kind === 'ssh' ? '/work' : cwd;
  // One clean-up in this order: the rooms write their last records as the panes close, which a folder on its way out refuses.
  let end = async () => {};
  t.after(async () => { await end(); await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const f = { pages, processes: [], saved: [], packets: [], sent: [], members: 0, sessions: ['member'], cursors: [], hooks: {} };
  const project = { id: 'p', kind, path: folder, terminals: [], restore: {} }, handlers = {};
  const memory = { openProjectMemory: async (_project, op) => op === 'worker-sessions' ? { available: f.sessions !== null, sessions: f.sessions ?? [] } : { available: true } };
  let live = null;
  const rooms = f.rooms = createRoomHistory({ userData: path.join(cwd, 'data'), memory, findTerminal: id => id === 'p' ? { project, record: project } : null,
    getSession: () => live, report: assert.fail, publish: packet => f.packets.push(packet) });
  const pane = (id, folderOf = folder) => ({ owner: 'gui', projectId: 'p', terminalId: 'p', agent: 'codex', cwd: folderOf, runtimeSessionId: `r-${id}`, providerSessionId: id });
  for (const [i, spec] of [pane('a'), pane('member'), pane('elsewhere', `${folder}-old`), pane('b'), pane('gone'), pane('now')].entries()) rooms.observe(spec, i + 1, { selected: true });
  const create = (spec, emit) => {
    const api = createEventStream(spec, emit), process = { id: spec.providerSessionId, alive: false, spec };
    let state = 'starting';
    process.say = value => { state = value; api.publish('session.state', { state, reason: null }); };
    f.processes.push(process);
    return { start: async () => assert.fail('an earlier conversation is never begun anew'),
      async resume() {
        process.alive = true; process.say('starting');
        if (process.id !== 'now') await f.hooks.resume?.(process);
        api.provider(process.id); process.say('idle');
        return { providerSessionId: process.id };
      },
      activity: () => ({ known: true, count: f.background ?? 0 }), applyRouting: async value => value, snapshot: () => ({ ...api.snapshot(), state, requests: f.requests ?? [] }),
      async interrupt() {}, async send(message) { f.sent.push([process.id, message.text]); return { clientMessageId: message.clientMessageId, status: 'consumed' }; },
      async close() { process.alive = false; } };
  };
  const listHistory = async (spec, { cursor, signal }) => {
    f.cursors.push(cursor); f.listed = spec;
    await f.hooks.list?.(signal);
    const at = Number(cursor ?? 0);
    return { sessions: f.pages[at] ?? [], nextCursor: at + 1 < f.pages.length ? String(at + 1) : null };
  };
  const deps = { rooms, adapterOf, store: { projects: [project] }, findProject: () => project, randomUUID: () => 'fixture', t: text => text, report: assert.fail };
  const { earlierConversations, listEarlier } = createNativeHost(deps).nativeRouterOptions(null, null, { listHistory });
  const unused = { facts: () => [], usage: { summary: () => ({}) } };
  const router = f.router = createRouter({ claude: unused, codex: { ...unused, create }, settings: { get: () => ({}) }, emit() {}, rooms, roomError: assert.fail,
    resolveSpec: id => ({ agent: 'codex', owner: 'gui', kind, projectId: 'p', terminalId: id, cwd: folder, providerSessionId: 'now', env: {} }),
    saveSession: (_id, value) => f.saved.push(value), membersWorking: async () => f.members, earlierConversations, listEarlier,
    activateNative: spec => { live = { agent: 'codex', nativeSpec: spec, nativeRuntimeSessionId: spec.runtimeSessionId }; }, ...options });
  registerIpc({ handle: (name, fn) => { handlers[name] = fn; }, router, settings: {}, claude: {} });
  end = async () => { await router.close(); await rooms.flush(); };
  await router.start('p', { agent: 'codex', resume: true });
  live = { agent: 'codex', nativeSpec: f.processes[0].spec, nativeRuntimeSessionId: f.processes[0].spec.runtimeSessionId };
  return Object.assign(f, { project, sid: () => router.snapshot('p').runtimeSessionId, first: router.snapshot('p').runtimeSessionId,
    list: (cursor, runtimeSessionId = router.snapshot('p').runtimeSessionId) => handlers['native:history']('p', 'codex', { runtimeSessionId, ...(cursor && { cursor }) }),
    pick: (id, runtimeSessionId = router.snapshot('p').runtimeSessionId) => handlers['native:open-history']('p', runtimeSessionId, id),
    // Nothing of the pane changed: the same session, alive and saved, and every other process gone.
    kept() {
      assert.equal(router.snapshot('p').runtimeSessionId, f.first);
      assert.deepEqual(f.processes.map(({ alive }) => alive), f.processes.map((_, i) => i === 0));
      assert.equal(f.saved.at(-1).providerSessionId, 'now');
    } });
}
const refused = (answer, expected) => assert.partialDeepStrictEqual(answer, expected);

for (const kind of ['local', 'ssh']) test(`${kind}: the list holds this pane's own earlier conversations in this folder, and opening one brings its room back`, async t => {
  const f = await open(t, { kind });
  assert.deepEqual(await f.list(), { sessions: [row('b', 7), row('a', 5)], nextCursor: null });
  assert.deepEqual([f.listed.cwd, f.listed.kind, f.listed.owner, f.listed.providerSessionId], [f.project.path, kind, 'gui', null]);
  const { runtimeSessionId } = await f.pick('a');
  assert.deepEqual([runtimeSessionId === f.sid(), runtimeSessionId === f.first], [true, false]);
  assert.deepEqual(f.processes.map(({ id, alive }) => [id, alive]), [['now', false], ['a', true]]);
  assert.partialDeepStrictEqual(f.saved.at(-1), { agent: 'codex', providerSessionId: 'a', interrupted: false });
  assert.deepEqual([f.rooms.context('p', 'p').segmentId, f.packets.at(-1).conversation, f.packets.at(-1).replace], ['r-a', 'r-a', true]);
  assert.deepEqual(f.sent, []);
  assert.deepEqual((await f.list()).sessions, [row('now', 9), row('b', 7)]);
  await f.pick('now');
  assert.equal(f.rooms.context('p', 'p').segmentId, 'r-now');
});

test('a long list comes in pages of thirty whose cursors belong to the session, and a cursor the CLI repeats ends it', async t => {
  const f = await open(t, { pages: [[row('b')], [row('a')]], options: { earlierConversations: async () => Array.from({ length: 70 }, (_, i) => `c${i}`),
    listEarlier: async (_spec, { cursor }) => ({ sessions: Array.from({ length: 25 }, (_, i) => row(`c${i + (cursor === 'x' ? 25 : 0)}`)), nextCursor: 'x' }) } });
  const first = await f.list(), second = await f.list(first.nextCursor);
  assert.deepEqual([first.sessions.length, second.sessions.length, second.nextCursor], [30, 20, null]);
  assert.equal(new Set([...first.sessions, ...second.sessions].map(({ id }) => id)).size, 50);
  assert.deepEqual(await f.list(first.nextCursor), second);
  refused(await f.list('unknown'), FAILED);
  refused(await f.list(undefined, 'r-old'), FAILED);
});

test('one that is gone, foreign, a member’s, in use or of another folder opens nothing', async t => {
  const f = await open(t);
  for (const id of ['gone', 'stranger', 'member', 'elsewhere', 'now']) refused(await f.pick(id), GONE);
  f.project.terminals = [{ id: 'other', restore: { agent: 'codex', threadId: 'b' } }];
  assert.deepEqual((await f.list()).sessions, [row('a', 5)]);
  refused(await f.pick('b'), GONE);
  refused(await f.pick('a', 'r-old'), FAILED);
  f.sessions = null;
  refused(await f.list(), FAILED);
  refused(await f.pick('a'), FAILED);
  assert.equal(f.processes.length, 1);
  f.kept();
});

test('work, a question, members, waiting mail and turns held for an update each refuse, at the click and again once the other is open', async t => {
  let mail = false;
  const f = await open(t, { options: { hasWaitingRoomMail: () => mail } });
  let resume;
  const holds = { turn: [() => f.processes[0].say('running'), () => f.processes[0].say('idle')], background: [() => { f.background = 1; }, () => { f.background = 0; }],
    question: [() => { f.requests = [{ requestId: 'q' }]; }, () => { f.requests = []; }], members: [() => { f.members = 1; }, () => { f.members = 0; }],
    mail: [() => { mail = true; }, () => { mail = false; }], update: [() => { resume = f.router.pauseTurns(); }, () => resume()] };
  for (const [name, [begin, end]] of Object.entries(holds)) {
    const before = f.processes.length;
    begin();
    refused(await f.pick('a'), BUSY);
    assert.equal(f.processes.length, before, name);
    end();
    f.hooks.resume = begin;
    refused(await f.pick('a'), BUSY);
    assert.equal(f.processes.length, before + 1, name);
    end();
    f.kept();
  }
  assert.equal(f.rooms.context('p', 'p').segmentId, 'r-now');
  f.hooks.resume = null;
  assert.equal((await f.pick('a')).ok, undefined);
});

test('one that does not open, a second click and a closed pane leave the conversation as it was', async t => {
  const f = await open(t), opening = Promise.withResolvers(), release = Promise.withResolvers();
  f.hooks.resume = () => { throw new Error('resume_unavailable'); };
  refused(await f.pick('a'), GONE);
  f.hooks.resume = () => { throw Object.assign(new Error('boom'), { code: 'rpc_timeout' }); };
  refused(await f.pick('a'), FAILED);
  f.kept();
  await f.router.send('p', f.first, { clientMessageId: 'm', text: 'go on', images: [] }, 'owner');
  assert.deepEqual(f.sent, [['now', 'go on']]);
  f.hooks.resume = () => { opening.resolve(); return release.promise; };
  const picked = f.pick('a');
  await opening.promise;
  refused(await f.pick('b'), BUSY);
  await f.router.forget('p');
  release.resolve();
  refused(await picked, FAILED);
  assert.deepEqual(f.processes.map(({ alive }) => alive), f.processes.map(() => false));
});

test('a seat saved while the other conversation opens keeps this one, which then takes the seat', async t => {
  const f = await open(t), routed = [];
  f.hooks.resume = () => { void f.router.applyRouting('p', { model: 'next', effort: null, fast: false }); };
  refused(await f.pick('a'), FAILED);
  await f.router.settled();
  f.kept();
  f.hooks.resume = null;
  await f.pick('a');
  routed.push(f.processes.at(-1).spec.providerSessionId, f.router.routingPending('p'));
  assert.deepEqual(routed, ['a', false]);
});

test('the window’s two calls accept only their own fields, and the old call answers as before', async () => {
  const handlers = {}, calls = [];
  registerIpc({ handle: (name, fn) => { handlers[name] = fn; }, settings: {}, claude: {}, router: {
    history: (...args) => { calls.push(args); return 'today'; }, earlierHistory: async () => { throw Object.assign(new Error('words'), { code: 'history_busy' }); },
    openHistory: async () => { throw new Error('words'); } } });
  assert.equal(handlers['native:history']('p', 'agy'), 'today');
  assert.deepEqual(calls, [['p', { agent: 'agy', list: true }]]);
  assert.throws(() => handlers['native:history']('p', 'codex'));
  for (const options of [null, {}, { runtimeSessionId: 'r', cursor: '' }, { runtimeSessionId: 'r', cwd: '/x' }]) assert.throws(() => handlers['native:history']('p', 'codex', options));
  assert.throws(() => handlers['native:open-history']('p', 'r', '../x'));
  assert.deepEqual(await handlers['native:history']('p', 'codex', { runtimeSessionId: 'r' }), { ok: false, code: 'history_busy', error: 'words' });
  assert.deepEqual(await handlers['native:open-history']('p', 'r', 'a'), { ok: false, code: 'history_failed', error: 'words' });
});

test('a failure after the pane took the other conversation gives the pane and its room back', async t => {
  let fail = true;
  const f = await open(t, { options: { bindRouting: spec => { if (fail && spec.providerSessionId === 'a') throw new Error('not bound'); } } });
  refused(await f.pick('a'), FAILED);
  f.kept();
  assert.equal(f.rooms.context('p', 'p').segmentId, 'r-now');
  fail = false;
  await f.pick('a');
  assert.equal(f.rooms.context('p', 'p').segmentId, 'r-a');
});
