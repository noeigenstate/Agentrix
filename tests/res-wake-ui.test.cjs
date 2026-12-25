// What main hears of a native card's message box: the draft and the focus that keep its session's process, told when they change.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');

function card(t, terminalId = 't1') {
  const told = [];
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession: { composer: (id, state) => told.push([id, state.draft, state.focused]) } } }) });
  const harness = hookHarness('src/features/native-session/draft-handoff.ts', { './native-bridge.ts': require('../src/features/native-session/native-bridge.ts'),
    './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null } });
  const drafts = { ...harness.load('src/features/native-session/draft-handoff.ts'), ...require('../src/features/native-session/composer-state.ts') };
  return { drafts, told, open: () => harness.render('useHandoff', terminalId, null, null), close: () => harness.dispose() };
}

test('a card tells its draft and focus once as it opens and then only when they change, and lets go as it closes', t => {
  const { drafts, told, open, close } = card(t);
  open(); open();
  assert.deepEqual(told.splice(0), [['t1', false, false]], 'a window loaded again clears what the one before told');
  drafts.writeBox('t1', { text: 'a' }); drafts.writeBox('t1', { text: 'ab' });
  assert.deepEqual(told.splice(0), [['t1', true, false]]);
  drafts.boxFocused('t1', true); drafts.boxFocused('t1', true); drafts.boxFocused('t2', false);
  assert.deepEqual(told.splice(0), [['t1', true, true]]);
  drafts.setAside('t1', [{ ...drafts.blankDraft(), text: 'unsent' }]); drafts.writeBox('t1', { text: '' });
  assert.deepEqual(told.splice(0), [], 'an unsent message is a draft too');
  drafts.takeOut('t1', drafts.draftsOf('t1').unsent[0].id); drafts.writeBox('t1', { images: ['data:image/png;base64,AAAA'] });
  assert.deepEqual(told.splice(0), [['t1', false, true], ['t1', true, true]], 'pictures alone are one');
  close();
  assert.deepEqual(told, [['t1', false, false]]);
});

test('main takes the state of a valid card, and a box left gives up only its own focus', () => {
  const handlers = new Map(), heard = [];
  registerIpc({ handle: (name, run) => handlers.set(name, run), router: { draftChanged: (...args) => heard.push(['draft', ...args]), focusChanged: id => heard.push(['focus', id]) } });
  const tell = handlers.get('native:composer');
  tell('t1', { draft: true, focused: true }); tell('t2', { draft: false, focused: false }); tell('t1', { draft: true, focused: false });
  assert.deepEqual(heard.splice(0), [['draft', 't1', true], ['focus', 't1'], ['draft', 't2', false], ['draft', 't1', true], ['focus', null]]);
  for (const args of [['', { draft: true, focused: true }], ['a b', { draft: true, focused: true }], ['t1', { draft: 1, focused: true }], ['t1', { draft: true }],
    ['t1', { draft: true, focused: true, more: 1 }], ['t1', null]]) assert.throws(() => tell(...args));
  assert.deepEqual(heard, []);
});

test('the page reaches main through one request', () => {
  let api; const asked = [];
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: { on() {}, removeListener() {}, send() {}, invoke: async (...args) => { asked.push(args); } } });
  api.nativeSession.composer('t1', { draft: true, focused: false });
  assert.deepEqual(asked, [['native:composer', 't1', { draft: true, focused: false }]]);
});
