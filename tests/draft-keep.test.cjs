// The owner's unsent drafts across a reload of the page: each `page` is the real draft store as a newly loaded window has it, over the same sessionStorage.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { registerApplicationIpc } = require('../electron/app/application-ipc.cjs');
const { createTypedDrafts } = require('../electron/app/typed-drafts.cjs');
const { createIpcAdapter } = require('../electron/shared/ipc.cjs');

const quote = { who: '前端', excerpt: 'the plan' }, picture = (letter, size = 8) => 'data:image/png;base64,' + letter.repeat(size);
const BACKEND = { seat: 'backend', name: '后端', model: 'm', agent: 'codex', running: [], lastRunId: null, billing: 'codex' };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;

// A page's storage with a limit in characters, as the browser's has one. writes: the keys written, in order.
function storage(limit = Infinity) {
  const held = new Map(), writes = [], size = () => [...held].reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  return { writes, held, getItem: key => held.get(key) ?? null, removeItem: key => { held.delete(key); }, setLimit: value => { limit = value; },
    setItem(key, value) {
      writes.push(key);
      if (size() - (held.get(key)?.length ?? 0) + key.length + value.length > limit) throw new DOMException('full', 'QuotaExceededError');
      held.set(key, value);
    } };
}
// A window as it is loaded, its card of the terminal drawn once. told: what main hears of the box; receipts: main's on the lead's messages.
function page(t, sessionStorage, id = 't1', receipts) {
  const told = [], window = Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession: { composer: (_id, { draft }) => told.push(draft) } } });
  stubGlobals(t, { window });
  const store = { resolveSwitch: () => null, useNativeEntry: () => receipts && { model: { receipts } }, takeHandoff: () => null };
  const load = rendererLoader({ react: { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] },
    './native-store.ts': store }, REAL);
  const drafts = load('src/features/native-session/draft-handoff.ts'), gone = load('src/shared/workspace-gone.ts'), room = load('src/shared/room-types.ts');
  drafts.useHandoff(id, null, null);
  return { drafts, gone, room, told, leave: () => window.dispatchEvent(new Event('pagehide')),
    all: () => { const { box, unsent } = drafts.draftsOf(id); return [box, ...unsent].map(draft => [draft.text, draft.images, draft.missing ?? 0, drafts.isUnsure(id, draft)]); } };
}
const EMPTY = ['', [], 0, false], LEAD = '';
const copied = ({ held }) => { const copy = storage(); held.forEach((value, key) => copy.held.set(key, value)); return copy; };
// The box's draft goes out as the view sends it: the box is empty first.
function send({ drafts }, draft, ways = [LEAD]) {
  drafts.writeBox('t1', draft);
  const { box } = drafts.draftsOf('t1');
  drafts.emptyBox('t1');
  return drafts.sendOut('t1', 'rs1', box, ways);
}
const mainCopy = ({ drafts }, cards = []) => structuredClone(drafts.carriable(drafts.forMain('t1', drafts.draftsOf('t1'), cards)));

test('after a reload the box and the unsent ones are back with words, quote, members and pictures, and main hears of a draft', t => {
  const kept = storage(), { drafts, leave, told } = page(t, kept);
  assert.deepEqual(told, [false]);
  drafts.writeBox('t1', { quote, targets: [BACKEND], images: [picture('A'), picture('B')] });
  drafts.setAside('t1', [{ ...drafts.blankDraft(), id: 'aside', text: 'later', images: [picture('A')] }]);
  drafts.writeBox('t1', { text: 'half a sentence' }); leave();
  for (let load = 0; load < 2; load++) {
    const next = page(t, kept), { box } = next.drafts.draftsOf('t1');
    assert.deepEqual(next.all(), [['half a sentence', [picture('A'), picture('B')], 0, false], ['later', [picture('A')], 0, false]]);
    assert.deepEqual([box.quote, box.targets], [quote, [BACKEND]]);
    assert.deepEqual(next.told, [true]);
  }
});

test('a key writes nothing: the words go once typing pauses, without the pictures again', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kept = storage(), { drafts, all } = page(t, kept);
  drafts.writeBox('t1', { images: [picture('A')] }); kept.writes.length = 0;
  for (const text of ['a', 'ab', 'abc']) { drafts.writeBox('t1', { text }); t.mock.timers.tick(100); }
  assert.deepEqual(kept.writes, []);
  t.mock.timers.tick(400); t.mock.timers.tick(400);
  assert.deepEqual(kept.writes, ['agentrix:drafts:t1']);
  t.mock.timers.tick(5000);
  assert.equal(kept.writes.length, 1, 'nothing runs while nothing happens');
  assert.deepEqual(page(t, kept).all(), all());
});

test('a draft sent or discarded before the reload does not come back, not even from the copy main has of an earlier switch', t => {
  const kept = storage(), { drafts } = page(t, kept);
  drafts.writeBox('t1', { text: 'sent', images: [picture('A')] }); drafts.setAside('t1', [{ ...drafts.blankDraft(), id: 'aside', text: 'discarded' }]);
  const { box } = drafts.draftsOf('t1'); drafts.emptyBox('t1');
  drafts.answerSend(drafts.sendOut('t1', 'rs1', box), LEAD, 'taken'); drafts.takeOut('t1', 'aside');
  // No pagehide: a crashed page has none.
  assert.doesNotMatch([...kept.held].join(), /"sent"|discarded|data:image/);
  const next = page(t, kept);
  assert.deepEqual([next.all(), next.told], [[EMPTY], [false]]);
  next.drafts.restoreDrafts('t1', { version: 1, text: 'sent', images: [], undelivered: [{ clientMessageId: 'aside', text: 'discarded' }] });
  assert.deepEqual(next.all(), [EMPTY]);
});

test('main’s copy after a reload during a switch adds only the refused messages no draft was made of, each once', t => {
  const kept = storage(), { drafts } = page(t, kept);
  drafts.setAside('t1', [{ ...drafts.blankDraft(), id: 'aside', text: 'unsent' }]);
  const copy = { version: 2, text: '', images: [], undelivered: [{ clientMessageId: 'aside', text: 'unsent' }, { clientMessageId: 'card', text: 'refused' }] }, next = page(t, kept);
  next.drafts.restoreDrafts('t1', copy); next.drafts.restoreDrafts('t1', copy);
  assert.deepEqual(next.all().map(([text]) => text), ['', 'unsent', 'refused']);
});

test('a terminal that closes takes its copy with it, also one that waits to be written', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kept = storage(), { drafts, gone, leave } = page(t, kept), shown = (...ids) => gone.workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]);
  shown('t1', 't2');
  drafts.writeBox('t1', { images: [picture('A')] }); drafts.writeBox('t2', { text: 'stays' }); drafts.writeBox('t1', { text: 'words' });
  shown('t2'); drafts.writeBox('t1', { text: 'late' }); t.mock.timers.tick(5000); leave();
  assert.deepEqual([...kept.held.keys()].sort(), ['agentrix:drafts', 'agentrix:drafts:t2']);
  assert.deepEqual(page(t, kept).all(), [EMPTY]);
});

test('a draft that may have been delivered keeps its warning, and goes once main says it was', t => {
  for (const delivered of [false, true]) {
    const kept = storage(), { drafts } = page(t, kept);
    const sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: 'maybe', images: [picture('A')] });
    drafts.answerSend(sent, drafts.LEAD, 'unknown');
    const next = page(t, kept);
    assert.deepEqual(next.all(), [EMPTY, ['maybe', [picture('A')], 0, true]]);
    assert.ok(next.drafts.draftsOf('t1').hidden.has(sent.messageId), 'main’s card of the same message is not shown beside it');
    next.drafts.hearLead('t1', id => id === sent.messageId && delivered ? 'taken' : null);
    assert.equal(next.all().length, delivered ? 1 : 2);
  }
});

test('a message on its way at the reload is settled by main’s word: taken it never comes back, refused once, and one main does not know with its warning', t => {
  for (const [word, back] of [['taken', []], ['refused', [['words', [picture('A')], 0, false]]], [null, [['words', [picture('A')], 0, true]]]]) {
    const kept = storage(), first = page(t, kept), sent = send(first, { text: 'words', images: [picture('A')] });
    for (let load = 0; load < 2; load++) {
      const next = page(t, kept), hear = () => next.drafts.hearLead('t1', id => id === sent.messageId ? word : null);
      hear(); next.drafts.keepCards('t1', 'rs1', []); hear();
      assert.deepEqual(next.all(), [EMPTY, ...back]);
      next.drafts.keepCards('t1', 'rs2', []);
      assert.deepEqual(next.all(), [EMPTY, ...back], 'also once another session is drawn');
    }
  }
});

test('a message main holds behind a turn stays on its way after a reload, and may have been delivered once its session is replaced', t => {
  for (const answered of [true, false]) {
    const kept = storage(), first = page(t, kept), sent = send(first, { text: 'waits' });
    if (answered) first.drafts.answerSend(sent, LEAD, null);
    const next = page(t, kept, 't1', answered ? {} : { [sent.messageId]: 'queued' });
    next.drafts.keepCards('t1', 'rs1', []);
    assert.deepEqual(next.all(), [EMPTY]);
    next.drafts.keepCards('t1', 'rs2', []);
    assert.deepEqual(next.all(), [EMPTY, ['waits', [], 0, true]]);
  }
});

test('a member’s message on its way at the reload waits for the room’s word, and comes back with its warning when the room does not know it', t => {
  for (const [status, back] of [['delivered', []], ['queued', []], ['failed', [['to one', [], 0, false]]], [null, [['to one', [], 0, true]]]]) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const kept = storage(), sent = send(page(t, kept), { text: 'to one', targets: [BACKEND] }, ['backend']), next = page(t, kept);
    next.drafts.keepCards('t1', 'rs1', []);
    assert.deepEqual(next.all(), [EMPTY]);
    if (status) {
      const messages = [{ messageId: sent.roomId, deliveries: next.room.hearWords('t1', sent.roomId, [{ target: { seat: 'backend' }, runId: null, status }]) }];
      window.dispatchEvent(new CustomEvent(next.room.ROOM_TOLD, { detail: { terminalId: 't1', messages } }));
    }
    t.mock.timers.tick(10_000);
    assert.deepEqual(next.all(), [EMPTY, ...back]);
    t.mock.timers.reset();
  }
});

test('the lead that took a message a member refused is no more on that draft after a reload', t => {
  const kept = storage(), first = page(t, kept), sent = send(first, { text: 'to both', targets: [{ ...BACKEND, seat: 'lead', lead: true }, BACKEND] }, [LEAD, 'backend']);
  first.drafts.answerSend(sent, 'backend', 'refused', 'why'); first.drafts.answerSend(sent, LEAD, 'taken');
  const next = page(t, kept);
  next.drafts.keepCards('t1', 'rs2', []); next.drafts.keepCards('t1', 'rs3', []);
  assert.deepEqual(next.all(), [EMPTY, ['to both', [], 0, false]]);
  assert.deepEqual(next.drafts.draftsOf('t1').unsent[0].targets.map(({ seat }) => seat), ['backend']);
});

test('typing without a pause is written every 2 seconds, so a crash loses no more than that', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kept = storage(), { drafts } = page(t, kept);
  drafts.holdBox('t1'); kept.writes.length = 0;
  for (let text = 'x'; text.length <= 100; text += 'x') { drafts.writeBox('t1', { text }); t.mock.timers.tick(100); }
  assert.ok(kept.writes.length >= 4 && kept.writes.length <= 6, `${kept.writes.length} writes in 10 s`);
  assert.ok(page(t, kept).all()[0][0].length >= 79);
});

test('main’s box is taken after a crash in a switch only where its words are the newer ones, and nothing appears twice', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kept = storage(), first = page(t, kept);
  first.drafts.setAside('t1', [{ ...first.drafts.blankDraft(), id: 'aside', text: 'unsent' }]);
  first.drafts.writeBox('t1', { text: 'half', quote });
  const older = mainCopy(first);
  first.drafts.writeBox('t1', { images: [picture('A')] }); first.drafts.writeBox('t1', { text: 'half a sentence' });
  const newer = mainCopy(first);
  for (const [copy, text] of [[older, 'half'], [newer, 'half a sentence']]) {
    const next = page(t, copied(kept));
    next.drafts.restoreDrafts('t1', copy);
    assert.deepEqual(next.all(), [[text, [picture('A')], 0, false], ['unsent', [], 0, false]]);
    assert.deepEqual(next.drafts.draftsOf('t1').box.quote, quote);
    assert.ok(mainCopy(next).version > copy.version, 'main takes what is written from here on');
  }
});

test('a refused message main’s copy had no room for whole comes back after a reload in a switch, with its missing pictures counted', t => {
  const kept = storage(), first = page(t, kept), big = letter => picture(letter, 9_000_000), id = crypto.randomUUID();
  first.drafts.writeBox('t1', { images: ['A', 'B', 'C'].map(big) });
  const copy = mainCopy(first, [{ clientMessageId: id, text: 'refused', images: [big('D')] }]), next = page(t, kept);
  next.drafts.restoreDrafts('t1', copy); next.drafts.restoreDrafts('t1', copy);
  assert.deepEqual(next.all().slice(1), [['refused', [], 1, false]]);
});

test('what the storage has of terminals that are gone goes with the first workspace after a load, and with a card never drawn since', t => {
  const kept = storage(), first = page(t, kept), shown = ({ gone }, ...ids) => gone.workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]);
  for (const id of ['main', 't1', 't2']) first.drafts.writeBox(id, { text: id, images: [picture(id)] });
  const next = page(t, kept, 't2');
  shown(next, 't1', 't2');
  assert.doesNotMatch([...kept.held].join(), /main/);
  shown(next, 't2');
  assert.deepEqual([[...kept.held].join().includes('t1'), kept.held.size], [false, 3]);
  shown(next, 'main', 't2');
  assert.deepEqual([page(t, kept, 'main').all(), page(t, kept, 't2').all()], [[EMPTY], [['t2', [picture('t2')], 0, false]]]);
});

test('the pictures of a card not drawn since the reload count too, so they leave room for another card’s words', t => {
  const kept = storage(), first = page(t, kept);
  first.drafts.writeBox('t1', { images: [picture('A', 20_000_000)] });
  const next = page(t, kept, 't2');
  next.drafts.writeBox('t2', { text: 'words', images: [picture('B', 20_000_000)] });
  assert.deepEqual(page(t, kept, 't2').all(), [['words', [], 1, false]]);
});

test('full or missing storage leaves the drafts alone: words before pictures, a picture without room counts as missing, and no older copy stays', t => {
  let kept, first;
  for (const [limit, size] of [[2000, 4000], [Infinity, 32_000_000]]) {
    kept = storage(limit); first = page(t, kept);
    first.drafts.writeBox('t1', { text: 'words' }); first.drafts.writeBox('t1', { images: [picture('A'), picture('B', size)] });
    assert.deepEqual(first.all(), [['words', [picture('A'), picture('B', size)], 0, false]]);
    assert.deepEqual(page(t, kept).all(), [['words', [picture('A')], 1, false]]);
  }
  kept.setLimit(0);
  first.drafts.writeBox('t1', { images: [] });
  assert.deepEqual([first.all(), kept.held.size], [[['words', [], 0, false]], 0]);
  const none = page(t, undefined); none.drafts.writeBox('t1', { text: 'typed' }); none.leave();
  assert.equal(none.all()[0][0], 'typed');
});

// Main's own handlers behind preload's bridge, the wire between them a copy.
function wired(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-keep-')), handlers = new Map(), noop = () => {}, frame = { url: 'agentrix://app/index.html' }, webContents = { mainFrame: frame };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const typedDrafts = createTypedDrafts({ file: path.join(dir, 'typed-drafts.json'), has: () => true, report: assert.fail }), event = { sender: webContents, senderFrame: frame };
  const known = { typedDrafts, createIpcAdapter, window: { webContents }, report: assert.fail, t: text => text, sessions: new Map(), store: { projects: [], settings: {} }, roomHost: null, rooms: null,
    ipcMain: { handle: (name, run) => handlers.set(name, run), on: (name, run) => handlers.set(name, run) } };
  registerApplicationIpc(new Proxy(known, { get: (host, key) => key in host ? host[key] : key === 'devUrl' ? '' : noop }));
  const call = (name, ...args) => handlers.get(name)(event, ...structuredClone(args));
  let bridge;
  loadPreload('electron/preload.cjs', { webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge ??= value; } },
    ipcRenderer: { on: noop, removeListener: noop, send: call, invoke: async (...args) => structuredClone(await call(...args)) } });
  return { typedDrafts, nativeSession: bridge.nativeSession };
}
test('main answers the page with the names of the pictures it kept, so one it had no room for is given again once another goes', async t => {
  const { typedDrafts, nativeSession } = wired(t), asked = [], answers = [];
  const load = rendererLoader({}, REAL), keep = load('src/features/native-session/draft-keep.ts');
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage: storage() }) });
  keep.keepWith({ keepTyped: (id, typed) => { asked.push(typed.pictures.map(({ name, data }) => [name, !!data])); const answer = nativeSession.keepTyped(id, typed); answers.push(answer); return answer; } });
  keep.tellAll();
  const large = ['A', 'B', 'C'].map(letter => picture(letter, 10_000_000)), late = picture('D', 4_000_000), read = () => ({ box, unsent: [], sends: [], revision: 1 });
  let box = { id: 'd', text: 'look', quote: null, images: [], targets: [] };
  const say = async images => { box = { ...box, images }; keep.keepCopy('t1', read, false); await Promise.all(answers); for (let step = 0; step < 10; step++) await null; await Promise.all(answers); };
  await say([...large, late]);
  const names = asked[0].map(([name]) => name);
  assert.deepEqual(await answers[0], { ok: true, value: names.slice(0, 3) }, 'the names of those kept, not the one without room');
  assert.deepEqual((await nativeSession.typedDrafts()).value.kept.map(([id, { missing }]) => [id, missing]), [['t1', 1]], 'without a terminal: every kept draft');
  await say([...large.slice(1), late]);
  assert.deepEqual(typedDrafts.all().kept[0][1].pictures.map(({ data }) => data[data.length - 1]), ['B', 'C', 'D']);
  assert.equal(typedDrafts.all().kept[0][1].missing, undefined);
});
