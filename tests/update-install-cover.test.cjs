// The cover over the window while an update restarts the app.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const FILE = 'src/features/updates/UpdateCover.tsx';

// A page of plain objects: a focus is told to the window as the browser does it.
function page(t, agentrix = {}) {
  const window = Object.assign(new EventTarget(), { agentrix }), document = { body: { focus() {} } };
  const node = () => ({ isConnected: true, showPopover() { this.open = true; },
    focus() { document.activeElement = this; window.dispatchEvent(Object.defineProperty(new Event('focusin'), 'target', { value: this })); } });
  document.activeElement = document.body;
  stubGlobals(t, { window, document });
  const send = (type, values = {}) => { const event = Object.assign(new Event(type, { cancelable: true }), values); window.dispatchEvent(event); return event; };
  return { window, document, node, send, guard: rendererLoader()('src/features/updates/cover-guard.ts') };
}

function cover(t, { guard, document }, { voice = { recording: null, busy: null }, quickDictation = () => {}, hooks } = {}) {
  const view = hookHarness(FILE, { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: text => text }, 'react-dom': { createPortal: (child, place) => ({ child, place }) }, './cover-guard.ts': guard,
    './top-window.ts': { useTopWindow: () => document.body }, './voice-input': { useVoice: select => select(voice), quickDictation } }, hooks);
  stubGlobals(t, {}, () => view.dispose());
  return { ...view, voice };
}

test('while it stands no key, shortcut, paste, drop, click or wheel gets past it, also to a listener of the window; afterwards all do', t => {
  const { window, node, send, guard } = page(t), heard = [];
  const types = ['keydown', 'keypress', 'paste', 'cut', 'pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu', 'dragover', 'drop'];
  for (const type of types) window.addEventListener(type, () => heard.push(type), true);
  const all = () => types.map(type => send(type, { dataTransfer: {}, code: 'KeyV', ctrlKey: true }).defaultPrevented);
  all(); assert.deepEqual(heard.splice(0), types);
  const lift = guard.guardPage(node());
  // Nothing else of the window listens to the wheel, so the cover does only while it stands.
  types.push('wheel'); window.addEventListener('wheel', () => heard.push('wheel'), true);
  assert.ok(all().every(Boolean)); assert.deepEqual(heard, []);
  lift();
  assert.ok(!all().some(Boolean)); assert.deepEqual(heard, types);
});

test('a key or button pressed before it came is let go of beneath; one pressed on it is not heard at all', t => {
  const { window, node, send, guard } = page(t), heard = [];
  for (const type of ['keyup', 'pointerup']) window.addEventListener(type, event => heard.push(event.code ?? type), true);
  guard.guardPage(node());
  send('keydown', { code: 'ControlLeft', repeat: true }); send('keyup', { code: 'ControlLeft' }); send('pointerup', { button: 0 });
  assert.deepEqual(heard.splice(0), ['ControlLeft', 'pointerup']);
  send('keydown', { code: 'KeyA' }); send('keyup', { code: 'KeyA' }); send('pointerdown', { button: 0 }); send('pointerup', { button: 0 });
  assert.deepEqual(heard, []);
});

test("the window's own buttons on the cover take a click, but no key", t => {
  const { window, node, send, guard } = page(t), shade = node(), heard = [], button = { closest: () => ({}) }, beneath = { closest: () => ({}) };
  shade.contains = target => target === button;
  for (const type of ['pointerdown', 'click', 'keydown']) window.addEventListener(type, () => heard.push(type), true);
  const at = (type, target) => window.dispatchEvent(Object.defineProperty(new Event(type, { cancelable: true }), 'target', { value: target }));
  guard.guardPage(shade);
  for (const target of [beneath, button]) for (const type of ['pointerdown', 'click', 'keydown']) at(type, target);
  assert.deepEqual(heard, ['pointerdown', 'click']);
});

test('minimize, maximize and close stand on the cover and reach main', t => {
  const calls = [], at = page(t, { minimize: () => calls.push('minimize'), maximize: () => calls.push('maximize'), close: () => calls.push('close') }), shade = at.node();
  const buttons = elements(cover(t, at, { hooks: { useRef: () => ({ current: shade }) } }).render('Shade').result).filter(({ props }) => props.onClick);
  for (const { props } of buttons) props.onClick();
  assert.deepEqual(calls, ['minimize', 'maximize', 'close']);
});

test('the focus leaves the box, stays on the cover whatever asks for it, and goes back with the words untouched', t => {
  const { document, node, guard } = page(t), box = Object.assign(node(), { value: 'half a sen' }), other = node(), shade = node();
  box.focus();
  const lift = guard.guardPage(shade);
  other.focus(); assert.equal(document.activeElement, shade);
  lift(); assert.deepEqual([document.activeElement, box.value], [box, 'half a sen']);
  // Its button went with the pop-up, which then hands the focus back to the box: the box gets it after the cover.
  document.activeElement = document.body;
  const again = guard.guardPage(shade);
  box.focus(); assert.equal(document.activeElement, shade);
  again(); assert.equal(document.activeElement, box);
});

test('it stands as a popover with the focus, and nothing of it reads as an open dialog', t => {
  const at = page(t), shade = at.node(), view = cover(t, at, { hooks: { useRef: () => ({ current: shade }) } });
  const all = elements(view.render('Shade').result);
  assert.deepEqual([shade.open, at.document.activeElement, all[0].props.popover], [true, shade, 'manual']);
  for (const { type, props } of all) assert.ok(type !== 'dialog' && !/dialog/.test(props.role) && props['aria-modal'] === undefined);
  assert.equal(all.find(({ type }) => type === 'p').props.id, all[0].props['aria-labelledby']);
});

test('main hears once for each restart, and not at all when the restart is taken back before', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const at = page(t, { confirmRestartCover: async () => { calls++; throw new Error('late'); } }), first = cover(t, at);
  const wait = () => { t.mock.timers.tick(400); t.mock.timers.tick(400); };
  first.render('UpdateCover'); assert.equal(calls, 0);
  wait(); assert.equal(calls, 1);
  first.voice.busy = 'a'; first.render('UpdateCover'); first.voice.busy = null; first.render('UpdateCover'); wait(); assert.equal(calls, 1);
  const second = cover(t, at); second.render('UpdateCover'); second.dispose(); wait(); assert.equal(calls, 1);
  cover(t, at).render('UpdateCover'); wait(); assert.equal(calls, 2);
});

test('a dictation under way is ended, and main hears only once its words are in', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0, ended = 0;
  const view = cover(t, page(t, { confirmRestartCover: async () => { calls++; } }), { voice: { recording: 'a', busy: null }, quickDictation: () => { ended++; } });
  const wait = () => { view.render('UpdateCover'); t.mock.timers.tick(400); t.mock.timers.tick(400); };
  wait(); assert.deepEqual([ended, calls], [1, 0]);
  Object.assign(view.voice, { recording: null, busy: 'a' }); wait(); assert.deepEqual([ended, calls], [1, 0]);
  view.voice.busy = null; wait(); assert.deepEqual([ended, calls], [1, 1]);
});

test('the words typed last are with main before it hears of the cover', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const told = [], ok = value => Promise.resolve({ ok: true, value });
  const at = page(t, { confirmRestartCover: () => { told.push('cover'); return ok(); } });
  const keeper = require('../src/features/native-session/draft-keep.ts');
  keeper.keepWith({ keepTyped: (_id, typed) => { told.push(typed.text); return ok([]); } }); keeper.tellAll();
  let text = '';
  const type = words => { text = words; keeper.keepCopy('a', () => ({ box: { id: 'd', text, quote: null, images: [], targets: [] }, unsent: [], sends: [], revision: 1 }), true); };
  type('half'); t.mock.timers.tick(399); type('half a sentence');
  cover(t, at).render('UpdateCover');
  for (let passed = 0; passed < 800; passed += 100) t.mock.timers.tick(100);
  assert.deepEqual(told, ['half a sentence', 'cover']);
});
