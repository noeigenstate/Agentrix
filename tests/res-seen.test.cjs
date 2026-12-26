// A minimized or hidden main window: main says it, the page stands still, and seen again it is up to date before its first frame.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { readCss } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { markSeen } = require('../src/shared/seen.ts');

function bridge() {
  const listeners = {}, sent = []; let api;
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: { on: (channel, run) => { listeners[channel] = run; }, removeListener: channel => { delete listeners[channel]; }, send: (...message) => sent.push(message) } });
  return { api, listeners, sent };
}

function mainWindow(platform) {
  const { api, listeners } = bridge(), told = [], throttled = [];
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, show: () => window.emit('show'), flashFrame() {},
    webContents: Object.assign(new EventEmitter(), { setBackgroundThrottling: value => throttled.push(value) }) });
  registerWindowLifecycle({ window, getSettings: () => ({}), isQuitting: () => false, clearAttention() {}, updateIndicators() {}, platform,
    send: (channel, value) => listeners[channel]?.({}, value) });
  api.onSeen(seen => told.push(seen));
  return { window, told, throttled };
}

for (const platform of ['win32', 'darwin', 'linux']) test(`the page hears that its window is minimized or hidden and back, and nothing of another window in front, on ${platform}`, () => {
  const { window, told, throttled } = mainWindow(platform);
  window.emit('ready-to-show');
  assert.deepEqual(told.splice(0), [true]);
  for (const event of ['blur', 'focus', 'maximize', 'unmaximize']) window.emit(event);
  window.webContents.emit('dom-ready');
  assert.deepEqual(told, []);
  assert.deepEqual(throttled.splice(0), platform === 'win32' ? [false, true, false] : [false], 'only on Windows may Chromium pause it, and only without the focus');
  for (const event of ['minimize', 'restore', 'hide', 'show']) window.emit(event);
  assert.deepEqual(told.splice(0), [false, true, false, true]);
  assert.deepEqual(throttled, [true, false, true, false]);
  window.emit('minimize'); window.emit('enter-full-screen');
  assert.deepEqual(told.splice(0), [false, true], 'a full-screen window comes back without a restore event');
  window.emit('minimize'); told.length = 0;
  window.webContents.emit('dom-ready');
  assert.deepEqual(told, [false], 'a page loaded again meanwhile is told as well');
});

// The document markSeen works on, at `now`, holding these animations.
function pageOf(t, animations = []) {
  const clock = { now: 1000 }, marks = new Set(), timeline = {}, heard = [];
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', hidden: false, timeline, getAnimations: () => animations,
    documentElement: { hasAttribute: name => marks.has(name), toggleAttribute: (name, on) => { if (on) marks.add(name); else marks.delete(name); } } });
  stubGlobals(t, { document, performance: { now: () => clock.now } }, () => markSeen(true));
  document.addEventListener('visibilitychange', event => heard.push({ unseen: marks.has('data-unseen'), bubbles: event.bubbles, hidden: document.hidden }));
  return { clock, timeline, heard };
}

test('the page is marked once for each change and hears it as a visibility change that hides nothing', t => {
  const { heard } = pageOf(t), quiet = { bubbles: false, hidden: false };
  markSeen(true); assert.deepEqual(heard, [], 'the window shown at the start is no news');
  markSeen(false); markSeen(false); markSeen(true); markSeen(true);
  assert.deepEqual(heard, [{ unseen: true, ...quiet }, { unseen: false, ...quiet }]);
});

test('seen again, a paused animation has the time away behind it before the page moves; others are left alone', t => {
  const paused = { playState: 'paused', currentTime: 40 }, running = { playState: 'running', currentTime: 40 };
  const scrolled = { playState: 'paused', currentTime: 40, timeline: {} }, { clock, timeline } = pageOf(t, [paused, running, scrolled]);
  paused.timeline = running.timeline = timeline;
  markSeen(false); clock.now += 5000;
  assert.equal(paused.currentTime, 40);
  markSeen(true);
  assert.deepEqual([paused, running, scrolled].map(({ currentTime }) => currentTime), [5040, 40, 40]);
});

test('one rule pauses every animation of an unseen window, over any rule that starts one', () => {
  const { blocks } = readCss('src/shared/seen.css');
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0].selectors, ['', '::before', '::after', '::backdrop'].map(part => `:root[data-unseen] *${part}`));
  assert.deepEqual(blocks[0].properties, { 'animation-play-state': 'paused !important' });
});

test('native.warm names the terminal to main, one way', () => {
  const { api, sent } = bridge();
  api.native.warm('t1');
  assert.deepEqual(sent, [['native:warm', 't1']]);
});
