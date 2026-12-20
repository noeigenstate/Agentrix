// Opening a project and going back to the overview lay the page out once before the flight starts: the only write before the reads is the
// shell's mark, the card's own mark goes on with its sizes, and the overview's scroll is written back only when there is one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

// The page the flight runs on: every size read and every write, in order. scroll is the overview's scroll when the card opened.
function page(log, scroll) {
  const read = (name, value) => () => { log.push(['read', name]); return value; };
  const marks = who => new Proxy({}, {
    set(target, key, value) { log.push(['write', `${who}+${String(key)}`]); target[key] = value; return true; },
    deleteProperty(target, key) { log.push(['write', `${who}-${String(key)}`]); delete target[key]; return true; },
  });
  const animation = () => ({ finished: new Promise(noop), cancel: noop });
  const slot = { getBoundingClientRect: read('slot', rect(240, 40, 960, 700)), getClientRects: read('slot shown', [{}]) };
  const panel = { parentElement: slot, dataset: marks('panel'), animate: () => { log.push(['write', 'animate']); return animation(); },
    style: { setProperty: key => log.push(['write', key]), removeProperty: noop }, getBoundingClientRect: read('panel', rect(20, 60, 300, 200)) };
  const area = { get scrollTop() { log.push(['read', 'scroll']); return scroll; }, set scrollTop(value) { log.push(['write', `scroll=${value}`]); },
    get scrollLeft() { return 0; }, set scrollLeft(_value) {} };
  const others = { '.titlebar': { getBoundingClientRect: read('titlebar', rect(0, 0, 1280, 36)) }, '.focus-sidebar': { animate: animation }, '.grid-area': area };
  return { dataset: marks('shell'), querySelector: selector => (selector.startsWith('[data-project-id') ? panel : others[selector] ?? null), querySelectorAll: () => [slot] };
}

function motion(t, scroll) {
  const log = [];
  let view;
  stubGlobals(t, {
    CSS: { escape: value => value }, ResizeObserver: class { observe() {} disconnect() {} },
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
    getComputedStyle: () => ({ visibility: 'visible' }),
  }, () => view?.dispose());
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts', {
    './motion': { motionReduced: () => false, observeMotion: () => noop }, './held-turns': { holdTurns: () => noop, spread: () => noop },
  });
  view.render('useProjectFocusMotion', 'smooth').result.root.current = page(log, scroll);
  const step = id => { view.render('useProjectFocusMotion', 'smooth').result.focus(id); log.length = 0; view.render('useProjectFocusMotion', 'smooth'); return [...log]; };
  return step;
}
const writesBefore = log => log.slice(0, log.findIndex(([kind]) => kind === 'read')).map(([, what]) => what);
const lastRead = log => log.findLastIndex(([kind]) => kind === 'read');

test('opening a card writes only the shell’s mark before it reads; the card’s mark goes on after the reads, with its sizes', t => {
  const log = motion(t, 0)('p');
  assert.deepEqual(writesBefore(log), ['shell+focusMotion']);
  const flight = log.findIndex(([, what]) => what === 'panel+focusFlight');
  assert.ok(flight > lastRead(log), `the card is lifted out after every read: ${log.map(entry => entry.join(':')).join(', ')}`);
  assert.deepEqual(log.slice(flight + 1, flight + 3).map(([, what]) => what), ['--focus-width', '--focus-height'], 'and its sizes follow at once');
});

test('going back writes the overview’s scroll only when it was scrolled, before the reads', t => {
  const unscrolled = motion(t, 0);
  unscrolled('p');
  assert.deepEqual(writesBefore(unscrolled(null)), ['shell+focusMotion'], 'an overview at its top is not written back: no layout of its own');
  const scrolled = motion(t, 300);
  scrolled('p');
  const back = scrolled(null);
  assert.deepEqual(writesBefore(back), ['scroll=300', 'shell+focusMotion'], 'a scrolled overview gets its place back before the flight reads');
  assert.ok(back.findIndex(([, what]) => what === 'panel+focusFlight') > lastRead(back));
});

// Measured in the window: each inherited custom property a moving card wrote on itself restyled all 1,360 elements of an open project (9 ms),
// and one :has() ahead of a "*" subject restyled the window for every node added inside a card (9 ms, several times as a project opened).
const styles = ['src/features/workspace/workspace.css', 'src/features/workspace/project-image.css', 'src/shared/styles/workbench.css'];

// Every property the real drag writes on the card it moves: picked up, moved within its own cell for a frame, let go and landing.
function dragWrites(t) {
  const written = [], frames = [], on = {}, box = rect(0, 0, 400, 280);
  let hold, view;
  const host = { addEventListener: (type, handler) => { on[type] = handler; }, removeEventListener: noop };
  const shape = { getBoundingClientRect: () => box, getClientRects: () => [box], animate: () => ({ finished: new Promise(noop), cancel: noop }) };
  const panel = { ...shape, dataset: { projectId: 'p' }, style: { setProperty: key => written.push(key) } };
  const slot = { ...shape, dataset: { projectSlot: 'p' }, offsetLeft: 0, offsetTop: 0, offsetWidth: 400, offsetHeight: 280 };
  const grid = { ...shape, ...host, closest: () => ({ ...shape, scrollTop: 0 }), querySelectorAll: () => [slot], setPointerCapture: noop, hasPointerCapture: () => false };
  stubGlobals(t, {
    window: { ...host, setTimeout: run => { hold = run; }, clearTimeout: noop, getSelection: () => null }, document: host,
    getComputedStyle: () => ({ transform: 'none' }), requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop,
  }, () => view?.dispose());
  view = hookHarness('src/features/workspace/useProjectReorder.ts', {
    './motion': { motionReduced: () => false, observeMotion: () => noop }, 'react-dom': { flushSync: run => run() }, './held-turns': { holdTurns: () => noop },
  });
  const pointer = at => ({ pointerId: 1, button: 0, isPrimary: true, clientX: at, clientY: at, preventDefault: noop });
  const target = { closest: selector => (selector === '.panel-header' ? { closest: () => panel } : null) };
  view.render('useProjectReorder', true, '', ['p'], async () => {}).result.onPointerDown({ ...pointer(60), target, currentTarget: grid });
  hold(); on.pointermove(pointer(90)); frames.shift()(0);
  on.pointerup(pointer(90)); while (frames.length) frames.shift()(0);
  return written;
}

test('a moving card writes on itself only custom properties registered as not inherited', t => {
  const flight = motion(t, 0), log = [...flight('p'), ...flight(null)];
  const written = [...log.filter(([kind]) => kind === 'write').map(([, what]) => what), ...dragWrites(t)];
  const names = new Set(written.filter(name => name.startsWith('--')));
  assert.ok(names.size >= 8, [...names].join(' '));
  const css = readCss('src/features/workspace/workspace.css');
  for (const name of names) assertRule(css, `@property ${name}`, { inherits: 'false' }, name);
});

test('no :has() of a card or the window stands ahead of a universal subject', () => {
  for (const file of styles) {
    const selectors = readCss(file).blocks.flatMap(block => block.selectors);
    assert.deepEqual(selectors.filter(selector => /:has\(.*\)[^)]*[\s>+~]\s*\*$/s.test(selector)), [], file);
  }
});
