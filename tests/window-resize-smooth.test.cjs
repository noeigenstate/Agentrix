// A window drawn larger or smaller: the browser lays the page out before the page hears of the new size, every turn of a long conversation included.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const HELD = 'src/shared/held-turns.ts', noop = () => {};

// A shell with one conversation of one turn, in a window whose size and frames the test sets. writes: each size the shell took, and whether its turns were held.
function resizable(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let frames = [];
  const turn = { dataset: {}, getElementsByTagName: () => ({ length: 10 }), querySelectorAll: () => [] }, writes = [], listeners = new Set();
  const conversation = { checkVisibility: () => true, querySelectorAll: () => [turn] };
  const held = () => 'turnsHeld' in shell.dataset;
  const style = new Proxy({}, { set(target, name, value) { target[name] = value; if (name === 'width') writes.push([value, held()]); return true; } });
  const shell = { dataset: {}, style, querySelectorAll: selector => (selector === '.reading-content' ? [conversation] : [turn].filter(each => 'turnSettled' in each.dataset)) };
  const window = { visualViewport: { width: 1600, height: 900 }, addEventListener: (type, run) => type === 'resize' && listeners.add(run),
    removeEventListener: (_type, run) => listeners.delete(run) };
  stubGlobals(t, { window, document: { documentElement: { dataset: {} }, querySelector: selector => (selector === '.app-shell' ? shell : null) },
    requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: () => { frames = []; } });
  return { shell, writes, listeners, held,
    resize(width, height) { window.visualViewport = { width, height }; listeners.forEach(run => run()); },
    draw(count = 4) { for (let frame = 0; frame < count; frame++) { const due = frames; frames = []; due.forEach(run => run()); } } };
}

test('the shell has a size of its own, and takes the window’s with the turns held first, in the event itself', t => {
  const page = resizable(t);
  rendererLoader()(HELD).followWindowSize(page.shell);
  assert.deepEqual([page.shell.style.width, page.shell.style.height, page.held()], ['1600px', '900px', false], 'nothing is held as the window starts');
  page.resize(1024.67, 768.5);
  assert.deepEqual([page.shell.style.width, page.shell.style.height], ['1024.67px', '768.5px'], 'to the fraction, on a scaled screen');
  assert.deepEqual(page.writes, [['1600px', false], ['1024.67px', true]]);
});

test('the turns stay held through a drag of the window’s edge and settle once it rests; the next drag holds them again', t => {
  const page = resizable(t);
  rendererLoader()(HELD).followWindowSize(page.shell);
  for (const width of [1500, 1400, 1300]) { page.resize(width, 900); t.mock.timers.tick(100); page.draw(); assert.equal(page.held(), true); }
  t.mock.timers.tick(50); assert.equal(page.held(), true, 'settling takes frames of its own');
  page.draw(); assert.equal(page.held(), false);
  page.resize(1600, 900); assert.equal(page.held(), true);
  t.mock.timers.tick(150); page.draw(); assert.equal(page.held(), false);
});

test('a page that goes in the middle of a drag listens no more, lets the turns go and gives the shell its own size back', t => {
  const page = resizable(t), stop = rendererLoader()(HELD).followWindowSize(page.shell);
  page.resize(1200, 700); stop(); page.draw();
  assert.deepEqual([page.listeners.size, page.held(), page.shell.style.width, page.shell.style.height], [0, false, '', '']);
});

test('the workspace’s shell follows the window from the moment the settings are in, once', t => {
  const page = resizable(t);
  const view = hookHarness('src/features/workspace/useWorkspaceAppearance.ts', { './UserAvatar': { setUserAvatar: noop }, './motion': { applyMotion: noop },
    './themes': { applyTheme: noop }, './terminal-renderer': { setTerminalRenderer: noop, warmGpuRenderer: noop }, './terminal-font': { terminalFontFamily: noop },
    './frame-warmup.ts': { warmProjectFrame: noop } });
  view.render('useWorkspaceAppearance', null); assert.equal(page.listeners.size, 0);
  for (const theme of ['mono', 'light']) view.render('useWorkspaceAppearance', { settings: { theme } });
  assert.deepEqual([page.listeners.size, page.shell.style.width], [1, '1600px']);
  view.dispose(); assert.equal(page.listeners.size, 0);
});
