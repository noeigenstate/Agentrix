// Opening a project and going back to the overview lay the page out once before the flight starts: the only write before the reads is the
// shell's mark, the card's own mark goes on with its sizes, and the overview's scroll is written back only when there is one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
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
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts', { './motion': { motionReduced: () => false, observeMotion: () => noop } });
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
