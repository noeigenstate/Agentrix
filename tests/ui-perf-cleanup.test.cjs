const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const gone = require('../src/shared/workspace-gone.ts');
const { applyEvents, emptyModel } = require('../src/features/native-session/native-model.ts');
const { keepRuns } = require('../src/shared/role-steps.ts');
const { seeEntries } = require('../src/features/reading/useStickToBottom.ts');
const { lineAt } = require('../src/features/files/editor-find.ts');
const { foregroundPoll, listingKey, nextPoll } = require('../src/features/files/explorer-poll.ts');

const event = (terminalId, sequence, type, payload, itemId = null) => ({
  terminalId, runtimeSessionId: 'rs1', connectionEpoch: 'e1', provider: 'claude', transport: 'sdk', sequence, type, itemId, turnId: null, payload, receivedAtMs: sequence,
});
const said = (terminalId, sequence = 1) => event(terminalId, sequence, 'item.upsert', { kind: 'agent-message', content: { text: 'hi' } }, 'i1');
// The workspace the app last showed, then the one without the terminal or project: what the stores hear when a terminal closes.
const close = (before, after) => { gone.workspaceShown(before); gone.workspaceShown(after); };

test('a closed terminal’s native session goes from the store, and a snapshot still on its way brings nothing back', async t => {
  const asked = new Map();
  stubGlobals(t, { window: { agentrix: { nativeSession: {
    onEvent: () => () => {}, onUsageChanged: () => () => {},
    snapshot: terminalId => new Promise(resolve => asked.set(terminalId, resolve)),
  } } } });
  // The store tells its readers of each change: a test reader hears it.
  let changed = () => {};
  const react = { useSyncExternalStore: (subscribe, snapshot) => { subscribe(() => changed()); return snapshot(); } };
  const store = rendererLoader({ react, './workspace-gone.ts': gone })('src/features/native-session/native-store.ts');
  t.after(() => store.disposeNativeStore());
  store.useNativeEntries();
  const reply = terminalId => asked.get(terminalId)({ ok: true, value: { lastSequence: 1, events: [said(terminalId)] } });
  const answer = terminalId => { const told = new Promise(resolve => { changed = resolve; }); reply(terminalId); return told; };
  store.ensureNativeSession('t1'); await answer('t1');
  assert.equal(store.nativeItem('t1', 'i1').content.text, 'hi');
  store.ensureNativeSession('t2');
  close([{ id: 'p', terminals: [{ id: 't1' }, { id: 't2' }, { id: 't3' }] }], [{ id: 'p', terminals: [{ id: 't3' }] }]);
  assert.equal(store.nativeItem('t1', 'i1'), undefined);
  // t2's answer is dealt with before t3's, which comes after it.
  reply('t2');
  store.ensureNativeSession('t3'); await answer('t3');
  assert.equal(store.nativeItem('t2', 'i1'), undefined);
  assert.equal(store.nativeItem('t3', 'i1').content.text, 'hi');
});

test('a closed terminal’s room pane goes; another pane stays', t => {
  let push = null;
  stubGlobals(t, { window: { addEventListener() {}, agentrix: { room: { onEntries: listener => { push = listener; return () => {}; } } } } });
  const roomLive = require('../src/features/room/room-live.ts');
  const roomShown = rendererLoader({ './room-live': roomLive })('src/features/room/room-shown.ts');
  const h = hookHarness('src/features/room/useRoomLive.ts', { './room-live': roomLive, './room-shown': roomShown, './workspace-gone.ts': gone });
  t.after(() => h.dispose());
  h.render('usePaneEntries', 'p', 'a');
  for (const terminalId of ['a', 'b']) push({ projectId: 'p', terminalId, entries: [{ id: `${terminalId}1`, blocks: [], speaker: { kind: 'owner' } }] });
  assert.equal(h.render('usePaneEntries', 'p', 'a').result.size, 1);
  close([{ id: 'p', terminals: [{ id: 'a' }, { id: 'b' }] }], [{ id: 'p', terminals: [{ id: 'b' }] }]);
  assert.equal(h.render('usePaneEntries', 'p', 'a').result.size, 0);
  assert.equal(h.render('usePaneEntries', 'p', 'b').result.size, 1);
});

test('late session events and usage news of a closed terminal take nothing back, until the workspace shows it again', async t => {
  let emit = null, usage = null;
  const asked = [];
  stubGlobals(t, { window: { agentrix: { nativeSession: {
    onEvent: listener => { emit = listener; return () => {}; }, onUsageChanged: listener => { usage = listener; return () => {}; },
    snapshot: async terminalId => { asked.push(terminalId); return { ok: true, value: { lastSequence: 1, events: [said(terminalId)] } }; },
  } } } });
  // The store tells its readers of each change: a test reader counts them, or hears the next one.
  let changed = () => {};
  const react = { useSyncExternalStore: (subscribe, snapshot) => { subscribe(() => changed()); return snapshot(); } };
  const store = rendererLoader({ react, './workspace-gone.ts': gone })('src/features/native-session/native-store.ts');
  t.after(() => store.disposeNativeStore());
  store.useNativeEntries();
  close([{ id: 'pg', terminals: [{ id: 'tg' }] }], []);
  const revision = store.useUsageRevision('pg');
  let told = 0;
  changed = () => { told++; };
  emit(said('tg')); usage({ projectId: 'pg' });
  // No snapshot is asked for, so nothing can come back later: the store stays as it was and tells no reader of a change.
  assert.deepEqual([asked, told, store.nativeItem('tg', 'i1'), store.useUsageRevision('pg')], [[], 0, undefined, revision]);
  gone.workspaceShown([{ id: 'pg', terminals: [{ id: 'tg' }] }]);
  const shown = new Promise(resolve => { changed = resolve; });
  emit(said('tg')); await shown;
  assert.equal(store.nativeItem('tg', 'i1').content.text, 'hi');
});

test('a room push for a closed terminal takes no pane back, until the workspace shows it again', t => {
  let push = null;
  stubGlobals(t, { window: { addEventListener() {}, agentrix: { room: { onEntries: listener => { push = listener; return () => {}; } } } } });
  const roomLive = require('../src/features/room/room-live.ts');
  const roomShown = rendererLoader({ './room-live': roomLive })('src/features/room/room-shown.ts');
  const h = hookHarness('src/features/room/useRoomLive.ts', { './room-live': roomLive, './room-shown': roomShown, './workspace-gone.ts': gone });
  t.after(() => h.dispose());
  h.render('usePaneEntries', 'pr', 'r1');
  const said = () => push({ projectId: 'pr', terminalId: 'r1', entries: [{ id: 'e1', blocks: [], speaker: { kind: 'owner' } }] });
  close([{ id: 'pr', terminals: [{ id: 'r1' }] }], []);
  said(); assert.equal(h.render('usePaneEntries', 'pr', 'r1').result.size, 0);
  gone.workspaceShown([{ id: 'pr', terminals: [{ id: 'r1' }] }]);
  said(); assert.equal(h.render('usePaneEntries', 'pr', 'r1').result.size, 1);
});

test('the explorer reads in front only, slows to 30 s while nothing changes, and a change or a return is read at once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = { focused: true, visibilityState: 'visible' }, target = new EventTarget();
  stubGlobals(t, { window: target, document: { hasFocus: () => page.focused, get visibilityState() { return page.visibilityState; } } });
  assert.deepEqual([0, 2, 3, 4, 5, 6, 9].map(nextPoll), [3000, 3000, 6000, 12000, 24000, 30000, 30000]);
  let reads = 0;
  const poll = foregroundPoll(() => { reads++; });
  assert.equal(reads, 1);
  for (let step = 0; step < 3; step++) t.mock.timers.tick(3000);
  assert.equal(reads, 4);
  t.mock.timers.tick(3000); assert.equal(reads, 4, 'the fourth quiet read waits 6 s');
  poll.restart(); t.mock.timers.tick(3000); assert.equal(reads, 5, 'a change brings back 3 s');
  target.dispatchEvent(new Event('blur')); t.mock.timers.tick(120_000); assert.equal(reads, 5);
  target.dispatchEvent(new Event('focus')); target.dispatchEvent(new Event('visibilitychange')); assert.equal(reads, 6, 'one read on return');
  page.visibilityState = 'hidden'; t.mock.timers.tick(3000); t.mock.timers.tick(120_000); assert.equal(reads, 6);
  poll.dispose();
});

test('a folder listing that changes between reads counts as a change, even for a file Git ignores', () => {
  const log = { name: 'out.log', path: 'out.log', kind: 'file', size: 10, mtimeMs: 1 };
  assert.equal(listingKey([log]), listingKey([{ ...log }]), 'the same listing is no change');
  for (const changed of [[{ ...log, size: 20 }], [{ ...log, mtimeMs: 2 }], [], [log, { ...log, name: 'b', path: 'b' }]]) assert.notEqual(listingKey(changed), listingKey([log]));
});

test('a fold copies only what its events change, and never the model before', () => {
  const start = applyEvents(emptyModel(), [said('t'), event('t', 2, 'input.receipt', { clientMessageId: 'c1', status: 'sent' })]).model;
  const { model } = applyEvents(start, [event('t', 3, 'item.delta', { channel: 'text', text: ' there' }, 'i1')]);
  for (const key of ['order', 'requests', 'receipts', 'refused']) assert.equal(model[key], start[key], key);
  assert.notEqual(model.items, start.items);
  assert.equal(model.items.i1.deltas.text, ' there'); assert.equal(start.items.i1.deltas.text, '');
  const next = applyEvents(model, [event('t', 4, 'input.receipt', { clientMessageId: 'c2', status: 'sent' }), event('t', 5, 'item.upsert', { kind: 'agent-message' }, 'i2')]).model;
  assert.deepEqual([Object.keys(model.receipts), model.order], [['c1'], ['i1']]);
  assert.deepEqual([Object.keys(next.receipts), next.order], [['c1', 'c2'], ['i1', 'i2']]);
});

test('role runs that read the same keep the identity of the ones before', () => {
  const before = new Map([['r1', { seat: 'frontend', title: 'A' }]]);
  assert.equal(keepRuns(before, new Map([['r1', { seat: 'frontend', title: 'A' }]])), before);
  const renamed = new Map([['r1', { seat: 'frontend', title: 'B' }]]);
  assert.equal(keepRuns(before, renamed), renamed);
});

test('the ids the scroll has seen are kept in place as entries stream and arrive, and read whole when one goes', () => {
  const ids = list => list.map(id => ({ id }));
  const seen = seeEntries(new Set(), ids(['a', 'b']));
  assert.equal(seeEntries(seen, ids(['a', 'b'])), seen);
  assert.equal(seeEntries(seen, ids(['z', 'a', 'b', 'c'])), seen);
  assert.deepEqual([...seen].sort(), ['a', 'b', 'c', 'z']);
  assert.deepEqual([...seeEntries(seen, ids(['a', 'c']))].sort(), ['a', 'c']);
  assert.deepEqual([...seeEntries(new Set(['a', 'b', 'c']), ids(['a', 'x', 'c']))].sort(), ['a', 'c', 'x'], 'a swap in the middle is seen');
});

test('the editor’s caret line counts line breaks before it', () => {
  const text = 'one\ntwo\nthree';
  assert.deepEqual([0, 3, 4, 8, text.length].map(position => lineAt(text, position)), [0, 0, 1, 2, 2]);
});

test('a picture closed while it is dragged stops listening to the window', t => {
  const listening = new Set();
  stubGlobals(t, { window: { addEventListener: (type, listener) => listening.add(listener), removeEventListener: (type, listener) => listening.delete(listener) } });
  const noop = () => null;
  const h = hookHarness('src/features/files/FilePopup.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './FilePreview': {}, './file-popup': {}, './i18n': { t: text => text },
  });
  const tree = h.render('Picture', { url: 'x.png', name: 'x.png' }).result;
  tree.props.ref.current = { scrollLeft: 0, scrollTop: 0 };
  const resize = listening.size;
  tree.props.onMouseDown({ button: 0, clientX: 1, clientY: 1, preventDefault() {} });
  assert.equal(listening.size, resize + 2);
  h.dispose();
  assert.equal(listening.size, 0);
});
