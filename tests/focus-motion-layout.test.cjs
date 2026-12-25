// Opening a project and going back to the overview lay the page out once before the flight starts: the only write before the reads is the
// shell's mark, the card's own mark goes on with its sizes, and the overview's scroll is written back only when there is one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
const sizes = () => ({ panel: rect(20, 60, 300, 200), slot: rect(240, 40, 960, 700) });

// The page the flight runs on: every size read and every write, in order. scroll is the overview's scroll when the card opened.
// box: where the card is drawn and its slot lies now; a retarget measures them again.
function page(log, scroll, box = sizes()) {
  const read = (name, value) => () => { log.push(['read', name]); return value; };
  const marks = who => new Proxy({}, {
    set(target, key, value) { log.push(['write', `${who}+${String(key)}`]); target[key] = value; return true; },
    deleteProperty(target, key) { log.push(['write', `${who}-${String(key)}`]); delete target[key]; return true; },
  });
  const animation = () => ({ finished: new Promise(noop), cancel: noop });
  const slot = { getBoundingClientRect: () => { log.push(['read', 'slot']); return box.slot; }, getClientRects: read('slot shown', [{}]) };
  const panel = { parentElement: slot, dataset: marks('panel'), animate: frames => { log.push(['write', 'animate', frames[0].transform]); return animation(); },
    style: { setProperty: key => log.push(['write', key]), removeProperty: noop }, getBoundingClientRect: () => { log.push(['read', 'panel']); return box.panel; } };
  const area = { get scrollTop() { log.push(['read', 'scroll']); return scroll; }, set scrollTop(value) { log.push(['write', `scroll=${value}`]); },
    get scrollLeft() { return 0; }, set scrollLeft(_value) {} };
  const others = { '.titlebar': { getBoundingClientRect: read('titlebar', rect(0, 0, 1280, 36)) }, '.focus-sidebar': { animate: animation }, '.grid-area': area };
  return { dataset: marks('shell'), querySelector: selector => (selector.startsWith('[data-project-id') ? panel : others[selector] ?? null), querySelectorAll: () => [slot] };
}

// observers: the callback of each ResizeObserver the flight makes.
function motion(t, scroll, box, observers = []) {
  const log = [];
  let view;
  stubGlobals(t, {
    CSS: { escape: value => value }, ResizeObserver: class { constructor(run) { observers.push(run); } observe() {} disconnect() {} },
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
    getComputedStyle: () => ({ visibility: 'visible' }),
  }, () => view?.dispose());
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts', {
    './motion': { motionReduced: () => false, observeMotion: () => noop }, './held-turns.ts': { holdTurns: () => noop, spread: () => noop },
  });
  view.render('useProjectFocusMotion', 'smooth').result.root.current = page(log, scroll, box);
  const step = id => { view.render('useProjectFocusMotion', 'smooth').result.focus(id); log.length = 0; view.render('useProjectFocusMotion', 'smooth'); return [...log]; };
  step.log = log;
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
  const area = { ...shape, scrollTop: 0, children: [] };
  const grid = { ...shape, ...host, parentElement: area, closest: () => area, querySelectorAll: () => [slot], setPointerCapture: noop, hasPointerCapture: () => false };
  stubGlobals(t, {
    window: { ...host, setTimeout: run => { hold = run; }, clearTimeout: noop, getSelection: () => null }, document: host,
    getComputedStyle: () => ({ transform: 'none' }), requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop,
  }, () => view?.dispose());
  view = hookHarness('src/features/workspace/useProjectReorder.ts', {
    './motion': { motionReduced: () => false, observeMotion: () => noop }, 'react-dom': { flushSync: run => run() }, './held-turns.ts': { holdTurns: () => noop },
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

const note = (inlineSize, blockSize) => [{ borderBoxSize: [{ inlineSize, blockSize }] }];

test('the slot’s note of the size the flight lands at reads nothing; a new size flies on from where the card is', t => {
  const observers = [], box = sizes(), step = motion(t, 0, box, observers);
  step('p');
  step.log.length = 0; observers.at(-1)(note(960, 700));
  assert.deepEqual(step.log, [], 'the first note, as the slot is observed, lays nothing out');
  box.slot = rect(240, 40, 900, 700); observers.at(-1)(note(900, 700));
  const reads = step.log.filter(([kind]) => kind === 'read').map(([, what]) => what);
  assert.ok(reads.includes('slot') && reads.includes('panel'), `a new size is measured, and the card where it is: ${reads.join(' ')}`);
  assert.ok(step.log.some(([, what]) => what === 'animate'), 'and flown to');
});

test('a card with no size to start from ends its flight instead of scaling by nothing', t => {
  const observers = [], box = sizes(), step = motion(t, 0, box, observers);
  step('p');
  box.panel = rect(0, 0, 0, 0); box.slot = rect(240, 40, 900, 700); step.log.length = 0;
  observers.at(-1)(note(900, 700));
  const writes = step.log.filter(([kind]) => kind === 'write');
  assert.equal(writes.some(([, what]) => what === 'animate'), false, writes.map(entry => entry.join(':')).join(', '));
  assert.ok(writes.some(([, what]) => what === 'panel-focusFlight'), 'the card lands in its slot');
});

// A card over fakes, with its activity pane and the menu's button.
function card(t, startTransition = run => run()) {
  const ActivityPane = () => null, focused = [];
  stubGlobals(t, { window: { agentrix: {} }, document: { addEventListener: noop, removeEventListener: noop } });
  const view = hookHarness('src/features/workspace/ProjectPanel.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './native-store.ts': { useNativeValue: select => select(new Map()) }, './ProjectTerminals': { ProjectTerminals: noop },
    './active-terminal': { useActiveTerminal: noop }, './ActivityPane': { ActivityPane }, './SubagentChip': { SubagentChip: noop }, './voice-input': { useVoice: () => ({}) },
    './i18n': { t: text => text }, './time': {}, './shortcuts': { shortcut: noop }, './ProjectImageDialog': {}, './IconButton': { IconButton: noop },
  }, { startTransition });
  t.after(() => view.dispose());
  const project = { id: 'p', name: 'P', path: '/p', kind: 'local', status: 'shell', terminals: [{ id: 't', status: 'shell' }], lastCompletedAt: null };
  const render = focus => view.render('ProjectPanel', { project, index: 0, hidden: false, focused: focus, activityOpen: true, onFocus: id => focused.push(id) });
  const { ActivityPaneLater } = view.load('src/features/workspace/ProjectPanel.tsx');
  const pane = tree => elements(tree).find(node => node.type === ActivityPaneLater);
  return { view, render, pane, ActivityPane, focused, find: predicate => elements(render(false).result).find(predicate) };
}

test('a card that expands builds its activity pane after the click’s render, with its column there at once; going back drops it at once', t => {
  const { render, pane } = card(t);
  assert.equal(pane(render(false).result), undefined);
  const { result } = render(true);
  assert.match(result.props.className, /has-activity/);
  let transitions = 0;
  const later = card(t, run => { transitions++; run(); }), [first, last] = later.view.render('ActivityPaneLater', pane(result).props).renders;
  assert.deepEqual([first, last.type === later.ActivityPane, last.props.projectId, transitions], [null, true, 'p', 1]);
  assert.equal(pane(render(false).result), undefined);
});

test('the card’s menu moves by the arrows, from its button too, and Escape closes it back to the button without expanding the card', t => {
  const { find, focused } = card(t), log = [], calls = [];
  const anchor = () => find(node => node.props.className === 'panel-menu-anchor'), menu = () => find(node => node.props.role === 'menu');
  assert.equal(anchor().props.onKeyDown, undefined, 'closed, every key is the page’s');
  find(node => node.props.label === '{name} 的更多操作').props.onClick();
  const items = ['a', 'b', 'c'].map(name => ({ focus: () => log.push(name) })), button = { focus: () => log.push('button') };
  const press = (key, target) => anchor().props.onKeyDown({ key, target, currentTarget: { querySelector: () => button, querySelectorAll: () => items },
    preventDefault: () => calls.push('prevent'), stopPropagation: () => calls.push('stop') });
  press('ArrowDown', button); press('ArrowUp', button); press('ArrowDown', items[2]); press('ArrowUp', items[1]); press('Enter', items[1]);
  assert.deepEqual([log, calls.length, !!menu()], [['a', 'c', 'a', 'a'], 8, true], 'Enter stays the item’s own');
  press('Escape', items[0]);
  assert.deepEqual([log.at(-1), calls.slice(-2), menu(), focused], ['button', ['prevent', 'stop'], undefined, []]);
});

test('a long project name gives way before its branch tag, keeping its first letters', () => {
  const css = readCss('src/features/workspace/workspace.css');
  assertRule(css, '.panel-name > span', { flex: '0 1000 auto', 'min-width': '2em' });
  assertRule(css, '.panel-name small', { flex: '0 1 auto', 'min-width': '0' });
});

// The small cards of the overview are heard by one Tab listener on the page, which reads every card before it writes any.
test('one Tab reads every small card before it takes anything out of the order, and the last card gone takes the listener with it', t => {
  const { skipUnseenInCard } = require('../src/features/workspace/card-tab.ts');
  const log = [], listeners = new Set(), restores = [];
  stubGlobals(t, { setTimeout: run => restores.push(run) });
  const page = { addEventListener: (_type, run) => listeners.add(run), removeEventListener: (_type, run) => listeners.delete(run) };
  const hidden = name => ({ name, tabIndex: 0, getAttribute: () => null, removeAttribute: () => log.push(`restore ${name}`),
    getBoundingClientRect() { log.push(`read ${name}`); return { top: -500, bottom: -480 }; } });
  const card = name => {
    const item = hidden(name);
    Object.defineProperty(item, 'tabIndex', { get: () => 0, set: () => log.push(`write ${name}`) });
    const scroller = { getBoundingClientRect: () => ({ top: 0, bottom: 400 }), querySelectorAll: () => [item] };
    return { ownerDocument: page, querySelectorAll: () => [scroller] };
  };
  const stops = [skipUnseenInCard(card('a')), skipUnseenInCard(card('b'))];
  assert.equal(listeners.size, 1);
  [...listeners][0]({ key: 'Tab', defaultPrevented: false });
  assert.deepEqual(log, ['read a', 'read b', 'write a', 'write b']);
  restores.forEach(run => run());
  assert.deepEqual(log.slice(4), ['restore a', 'restore b']);
  stops[0](); assert.equal(listeners.size, 1); stops[1](); assert.equal(listeners.size, 0);
});

test('an overview card is raised by a layer over it, which a project in focus has not', () => {
  const sheet = readCss('src/features/workspace/workspace.css');
  assertRule(sheet, '.app-shell:not(.focus-mode) .project-panel::after', { 'box-shadow': 'var(--raised)', 'pointer-events': 'none' });
  assert.equal(sheet.rule('.project-panel')['box-shadow'], undefined);
});
