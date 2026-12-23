// What kept the window's frames waiting as a project opens, a dialog shows or the activity pane comes and goes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const HELD = 'src/features/workspace/held-turns.ts', noop = () => {};
// A window with one conversation of two turns, and its frames.
function page(t, globals = {}) {
  let frames = [];
  const turns = [0, 1].map(() => ({ dataset: {}, getElementsByTagName: () => ({ length: 500 }), querySelectorAll: () => [] }));
  const conversation = { checkVisibility: () => true, querySelectorAll: () => turns };
  const shell = { dataset: {}, querySelectorAll: selector => selector === '.reading-content' ? [conversation] : turns.filter(turn => 'turnSettled' in turn.dataset) };
  stubGlobals(t, { document: { body: {}, activeElement: null }, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: () => { frames = []; }, ...globals });
  return { shell, held: () => 'turnsHeld' in shell.dataset, tick() { const due = frames; frames = []; due.forEach(run => run()); } };
}

test('a dialog opens with the turns out of sight held, so the window behind it is not restyled whole; closed, they settle a few in each frame', t => {
  const { shell, held, tick } = page(t), { showModalHeld } = rendererLoader()(HELD), opened = [];
  const dialog = { closest: () => shell, showModal: () => opened.push(held()) };
  const close = showModalHeld(dialog), closeInner = showModalHeld(dialog);
  assert.deepEqual(opened, [true, true], 'held before the dialog makes the window inert');
  closeInner(); for (let frame = 0; frame < 6; frame++) tick();
  assert.equal(held(), true, 'a dialog over another gives nothing back while that one shows');
  close(); assert.equal(held(), true);
  for (let frame = 0; frame < 4; frame++) tick();
  assert.equal(held(), false);
  assert.equal(showModalHeld({ closest: () => null, showModal: noop }), undefined);
});

test('a closed dialog gives the focus back where it was, without scrolling; not to what is gone, nor away from where the owner went', t => {
  const body = {}, given = [], document = { body, activeElement: body };
  const { shell } = page(t, { document }), { showModalHeld } = rendererLoader()(HELD);
  // Taken off the page while it shows, a dialog leaves the focus on the body.
  const open = (opener, at = body, inside = []) => {
    document.activeElement = opener;
    const close = showModalHeld({ closest: () => shell, showModal() {}, contains: node => inside.includes(node) });
    document.activeElement = at; close(); close();
    return given.splice(0);
  };
  const box = { isConnected: true, focus(options) { given.push(options); document.activeElement = box; } };
  assert.deepEqual(open(box), [{ preventScroll: true }], 'once');
  const field = {};
  assert.deepEqual(open(box, field, [field]), [{ preventScroll: true }], 'closed with the focus still in it');
  assert.deepEqual(open(box, {}), [], 'the owner is elsewhere by then');
  assert.deepEqual(open({ ...box, isConnected: false }), [], 'it is gone');
  assert.deepEqual(open(body), [], 'nothing had it');
});

test('the activity pane shown or hidden holds the turns in that frame, before the conversation has its new width', t => {
  const { shell, held, tick } = page(t, { document: { documentElement: { dataset: {} }, querySelector: selector => (selector === '.app-shell' ? shell : null) } });
  const view = hookHarness('src/features/workspace/useWorkspaceAppearance.ts', { './UserAvatar': { setUserAvatar: noop }, './motion': { applyMotion: noop },
    './themes': { applyTheme: noop }, './terminal-renderer': { setTerminalRenderer: noop, warmGpuRenderer: noop }, './terminal-font': { terminalFontFamily: noop } });
  const show = (activityPane, more) => { view.render('useWorkspaceAppearance', { settings: { activityPane, ...more } }); return held(); };
  assert.deepEqual([show(true), show(true, { theme: 'light' })], [false, false], 'nothing is held as the window starts or another setting changes');
  for (const shown of [false, true]) {
    assert.equal(show(shown), true);
    for (let frame = 0; frame < 4; frame++) tick();
    assert.equal(held(), false);
  }
  view.dispose();
});

test('the frame of a project in use is drawn once while the window is idle, and taken away; not with a project open', t => {
  const idle = [], body = [];
  let open = false;
  const createElement = () => ({ inside: [], append(...nodes) { this.inside.push(...nodes); }, setAttribute: noop, remove() { body.splice(body.indexOf(this), 1); } });
  const { tick } = page(t, { requestIdleCallback: run => idle.push(run),
    document: { createElement, body: { append: node => body.push(node) }, querySelector: () => (open ? {} : null) } });
  const start = () => rendererLoader()('src/features/workspace/frame-warmup.ts').warmProjectFrame;
  const warm = start();
  warm(); warm(); assert.deepEqual([idle.length, body.length], [1, 0], 'nothing is drawn before the window is idle');
  idle.shift()();
  assert.deepEqual([body[0].className, body[0].inside[0].inside.map(node => node.className)], ['focus-mode frame-warmup', ['focus-sidebar', 'main-workspace']]);
  tick(); tick(); assert.equal(body.length, 1); idle.shift()(); assert.equal(body.length, 0);
  open = true; start()(); idle.shift()(); assert.equal(body.length, 0);
  const { opacity, contain, 'pointer-events': pointer } = readCss('src/features/workspace/workspace.css').rule('.frame-warmup');
  assert.deepEqual([Number(opacity) > 0 && Number(opacity) < .002, contain, pointer], [true, 'strict', 'none'], 'drawn, unseen and out of the way');
});

test('a text box’s resize corner is not Chromium’s own, whose first drawing held a frame for some 90 ms', () => {
  const corner = readCss('src/features/settings/settings.css').rule('textarea::-webkit-resizer');
  assert.ok(corner.background); assert.doesNotMatch(corner.background, /gradient/);
});

test('between the explorer and the activity pane in a narrow window the conversation gives up its side margins', () => {
  const rule = readCss('src/features/workspace/workspace.css').rule('.focus-mode .project-panel.has-activity .reading-view',
    '@media (min-width: 1001px)', '@container project-slot (max-width: 820px)');
  assert.deepEqual(rule, { '--reading-left': '12px', '--reading-right': '12px' });
});
