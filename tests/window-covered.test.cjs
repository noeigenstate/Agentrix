// A window others cover completely. On Windows Chromium finds it and hides the page, which then stands still as a minimized one does; one with the focus never does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMainWindow } = require('../electron/app/window-startup.cjs');
const { EventEmitter } = require('node:events');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { isSeen, markSeen, paceMarks } = require('../src/shared/seen.ts');
const { everySecond } = require('../src/shared/useNow.ts');

function throttling(platform) {
  const calls = [], webContents = Object.assign(new EventEmitter(), { setBackgroundThrottling: value => calls.push(value) });
  const window = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false, show() {}, flashFrame() {} });
  registerWindowLifecycle({ window, platform, getSettings: () => ({}), isQuitting: () => false, clearAttention() {}, updateIndicators() {}, send() {} });
  return (...events) => { for (const event of events) window.emit(event); return calls.splice(0); };
}

test('on Windows every way back to the window ends the pause, and none asks twice: asked again, Electron would draw a hidden page', () => {
  const after = throttling('win32');
  assert.deepEqual(after('show', 'focus', 'focus'), [false]);
  assert.deepEqual(after('blur', 'blur', 'minimize', 'hide'), [true]);
  assert.deepEqual(after('focus', 'restore', 'show'), [false], 'a click, with no other event, is enough');
  assert.deepEqual(after('minimize', 'blur'), [true]);
  assert.deepEqual(after('restore', 'blur'), [false, true]);
  assert.deepEqual(after('enter-full-screen', 'focus', 'leave-full-screen'), [false], 'full screen pauses nothing');
});

test('on macOS and Linux the focus changes nothing, and each show and hide asks as before', () => {
  for (const platform of ['darwin', 'linux']) assert.deepEqual(throttling(platform)('show', 'blur', 'focus', 'minimize', 'hide', 'show'), [false, true, true, false], platform);
});

test('on Windows a close to the tray allows the pause before the window hides: Chromium tells the page only then, and one kept awake misses it', () => {
  const calls = [], webContents = Object.assign(new EventEmitter(), { setBackgroundThrottling: value => calls.push(value) });
  const window = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false, show() {}, flashFrame() {},
    hide() { calls.push('hide'); for (const event of ['hide', 'blur']) window.emit(event); } });
  registerWindowLifecycle({ window, platform: 'win32', getSettings: () => ({ closeToTray: true }), hasTray: () => true, isQuitting: () => false,
    clearAttention() {}, updateIndicators() {}, send() {} });
  for (let time = 1; time <= 2; time++) {
    for (const event of ['show', 'focus']) window.emit(event);
    window.emit('close', { preventDefault() {} });
    assert.deepEqual(calls.splice(0), [false, true, 'hide'], `close ${time}`);
  }
});

test('only on Windows are the timers of a covered page kept at their pace', () => {
  const made = platform => createMainWindow({ BrowserWindow: class { constructor(options) { this.options = options; } }, t: text => text, windowBackgroundColor: () => '', root: '', process: { platform } })
    .options.webPreferences;
  assert.deepEqual(made('win32').additionalArguments, ['--disable-background-timer-throttling']);
  for (const platform of ['darwin', 'linux']) assert.equal('additionalArguments' in made(platform), false, platform);
});

// The page, with the window's focus events and Chromium's word on whether it is hidden.
function pageOf(t) {
  const clock = { now: 1000 }, marks = new Set(), timeline = {}, shown = [], state = { focused: true }, target = new EventTarget();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', timeline, getAnimations: () => shown, hasFocus: () => state.focused,
    documentElement: { hasAttribute: name => marks.has(name), toggleAttribute: (name, on) => { if (on) marks.add(name); else marks.delete(name); } } });
  stubGlobals(t, { document, performance: { now: () => clock.now }, addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target) },
    () => { document.visibilityState = 'visible'; markSeen(true); stop(); });
  const stop = paceMarks();
  return { clock, timeline, shown, unseen: () => marks.has('data-unseen'),
    chromium(visibilityState) { document.visibilityState = visibilityState; document.dispatchEvent(new Event('visibilitychange')); },
    focus(focused) { state.focused = focused; target.dispatchEvent(new Event(focused ? 'focus' : 'blur')); } };
}

test('covered, the page is marked unseen; uncovered, what came meanwhile stands there whole and every clock is told once', t => {
  const { clock, timeline, shown, unseen, chromium, focus } = pageOf(t);
  let told = 0;
  t.after(everySecond(() => told++));
  focus(false); chromium('hidden');
  assert.deepEqual([unseen(), isSeen()], [true, false]);
  t.mock.timers.tick(180_000); clock.now += 180_000;
  assert.equal(told, 0);
  const entrance = { playState: 'paused', currentTime: 0, timeline }; shown.push(entrance);
  chromium('visible');
  assert.deepEqual([unseen(), isSeen(), told, entrance.currentTime], [false, true, 1, 180_000]);
});

test('minimized and covered at once, the page is seen only when both are over, in either order', t => {
  const { unseen, chromium, focus } = pageOf(t), back = [() => markSeen(true), () => chromium('visible')];
  focus(false);
  for (const [first, second] of [back, back.toReversed()]) {
    markSeen(false); chromium('hidden');
    first(); assert.equal(unseen(), true);
    second(); assert.equal(unseen(), false);
  }
});

test('a page called hidden by mistake counts as seen as soon as its window has the focus, and its clocks run', t => {
  const { unseen, chromium, focus } = pageOf(t);
  let told = 0;
  t.after(everySecond(() => told++));
  focus(false); chromium('hidden'); focus(true);
  assert.deepEqual([unseen(), isSeen(), told], [false, true, 1]);
  t.mock.timers.tick(3000); assert.equal(told, 4);
  focus(false); assert.deepEqual([unseen(), isSeen()], [true, false]);
});
