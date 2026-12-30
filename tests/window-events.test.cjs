const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerWindowContents, registerWindowLifecycle, setShortcutRecording } = require('../electron/app/window-events.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');

function renderer(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(console, 'error', () => {});
  const window = new EventEmitter(), actions = [];
  window.webContents = new EventEmitter();
  window.isDestroyed = () => false;
  window.reload = () => actions.push('reload');
  window.quitting = false;
  registerWindowLifecycle({
    window, getSettings: () => ({}), isQuitting: () => window.quitting,
    showRendererFailure: () => actions.push('failure'),
  });
  const crash = () => window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  return { window, actions, crash };
}

test('while an update restarts the app no edit key changes the words under its cover; afterwards they work again', () => {
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } }), done = [];
  let restarting = true;
  for (const action of ['undo', 'redo', 'cut', 'paste']) contents[action] = () => done.push(action);
  registerWindowContents({ window: { webContents: contents }, getActiveTerminal: () => null, getActiveFileTree: () => null, getShortcuts: () => ({}), isRestarting: () => restarting });
  const press = key => contents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key, code: `Key${key.toUpperCase()}`, control: true, meta: process.platform === 'darwin' });
  const all = () => ['z', 'y', 'x', 'v'].forEach(press);
  all(); assert.deepEqual(done, []);
  restarting = false;
  all(); assert.deepEqual(done, ['undo', 'redo', 'cut', 'paste']);
});

test('undo, redo, cut and paste act only in the text box with the focus, in every page the window loads', () => {
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } });
  registerWindowContents({ window: { webContents: contents }, getActiveTerminal: () => null, getActiveFileTree: () => 'p', getShortcuts: () => ({}) });
  const element = editable => ({ matches: selector => selector === ':read-write' && editable, focus() { page.activeElement = this; } });
  const button = element(false), box = element(true), other = element(true), done = [];
  // Chromium's one undo history: the step belongs to `edited`, and running it takes the focus there.
  let edited = other, listener;
  const page = { activeElement: button, execCommand: name => { done.push(name); page.activeElement = edited; } };
  contents.executeJavaScript = async code => new Function('globalThis', code)({ document: page,
    addEventListener(type, heard) { assert.equal(type, 'beforeinput'); listener = heard; } });
  const held = inputType => { let prevented = false; listener({ inputType, preventDefault() { prevented = true; } }); return prevented; };
  for (let load = 0; load < 2; load++) {
    listener = null; contents.emit('dom-ready'); page.activeElement = button;
    assert.deepEqual(['historyUndo', 'historyRedo', 'deleteByCut', 'insertFromPaste'].map(held), [true, true, true, true]);
    assert.deepEqual(done, []); assert.equal(page.activeElement, button);
  }
  page.activeElement = box;
  assert.deepEqual(['deleteByCut', 'insertFromPaste', 'insertText'].map(held), [false, false, false], 'the box takes them as before');
  edited = box; held('historyUndo'); held('historyRedo');
  assert.deepEqual(done.splice(0), ['undo', 'redo']);
  edited = other; held('historyUndo'); held('historyRedo');
  assert.deepEqual(done, ['undo', 'redo', 'redo', 'undo'], 'a step of another box is put back');
  assert.equal(page.activeElement, box);
});

test('a failed update restores the renderer even when quitting outlasts the reload delay', t => {
  const { window, actions, crash } = renderer(t);
  window.quitting = true;
  crash();
  crash();
  t.mock.timers.tick(250);
  assert.deepEqual(actions, []);
  window.quitting = false; // The install controller received status "error".
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload']);
});

test('a quick install error keeps the normal reload delay and a real quit cancels recovery', t => {
  const { window, actions, crash } = renderer(t);
  window.quitting = true;
  crash();
  window.quitting = false;
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload']);
  crash();
  window.quitting = true;
  t.mock.timers.tick(500);
  window.emit('closed');
  window.quitting = false;
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload']);
});

test('a cancelled quit preserves the crash limit and reports failure only once', t => {
  const { window, actions, crash } = renderer(t);
  for (const delay of [250, 500, 1000]) {
    crash();
    t.mock.timers.tick(delay);
  }
  window.quitting = true;
  crash();
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload', 'reload', 'reload']);
  window.quitting = false;
  t.mock.timers.tick(250);
  assert.equal(actions[3], 'failure');
  crash();
  t.mock.timers.tick(250);
  assert.deepEqual(actions, ['reload', 'reload', 'reload', 'failure']);
});

test('Escape inside a web page’s frame is told to its own window, with nothing in it, and still reaches the page', () => {
  const sent = [], contents = Object.assign(new EventEmitter(), { send: (...message) => sent.push(message), setWindowOpenHandler() {},
    session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } });
  let terminal = null;
  registerWindowContents({ window: { webContents: contents }, getActiveTerminal: () => terminal, getActiveFileTree: () => null, getShortcuts: () => ({}) });
  const top = { parent: null }, inner = { parent: top };
  const press = (key, focusedFrame, type = 'keyDown') => { contents.focusedFrame = focusedFrame;
    contents.emit('before-input-event', { preventDefault: () => assert.fail('the key is not held back') }, { type, key, code: key }); };
  press('Escape', top); press('Escape', null); press('Escape', inner, 'keyUp'); press('Tab', inner);
  assert.deepEqual(sent, []);
  press('Escape', inner);
  assert.deepEqual(sent, [['window:frame-escape']]);
  terminal = 't'; setShortcutRecording(contents, true); press('Escape', inner);
  assert.equal(sent.length, 2, 'whatever main still holds for the window behind the page');
  const listeners = {}; let api, told = 0;
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, bridge) => { api = bridge; } },
    ipcRenderer: { on: (channel, listener) => { listeners[channel] = listener; }, removeListener: channel => { delete listeners[channel]; } } });
  const off = api.onFrameEscape(() => told++);
  listeners[sent[0][0]]({});
  assert.equal(told, 1, 'the window hears the name main sends');
  off(); assert.deepEqual(listeners, {});
});
