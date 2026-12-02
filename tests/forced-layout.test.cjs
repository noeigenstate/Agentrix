// The window must not make the page lay itself out again from inside a render: a quote or a long message measures itself only when the browser
// reports its size, an overview step redraws only the cards it changes, an expand reads its sizes in one go, and a terminal off screen in the
// DOM renderer (兼容模式) draws no rows until it shows again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const noop = () => {};
const icons = new Proxy({}, { get: () => noop });

// A stand-in for the browser's size reports: observing an element queues one report; report() delivers it, as the browser does after layout.
function observers(t) {
  const live = new Set(), made = [];
  class ResizeObserver {
    constructor(callback) { this.callback = callback; this.targets = new Set(); made.push(this); }
    observe(target) { this.targets.add(target); live.add(this); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); live.delete(this); }
  }
  const mutations = [];
  class MutationObserver {
    constructor(callback) { this.callback = callback; mutations.push(this); }
    observe() {} disconnect() {}
  }
  stubGlobals(t, { ResizeObserver, MutationObserver });
  const report = () => { for (const observer of [...live]) if (observer.targets.size) observer.callback([...observer.targets].map(target => ({ target }))); };
  return { report, made, mutations };
}

// A laid-out box whose height reads are counted.
function measuredBox(log, { scroll = 40, client = 20 } = {}) {
  return {
    get scrollHeight() { log.reads++; return scroll; }, get clientHeight() { log.reads++; return client; },
    classList: { contains: name => name === 'is-folded' },
  };
}

test('a quote rendered again with the same words and width reads no height; its first report, a new width and new words read it once each', t => {
  const browser = observers(t), log = { reads: 0 }, line = measuredBox(log);
  const element = { querySelectorAll: () => [line] }, ref = { current: element };
  const view = hookHarness('src/features/reading/ReplyQuote.tsx', {
    '@phosphor-icons/react': icons, './i18n': { t: text => text }, './useSeatNames.ts': { useTeam: () => null },
    './file-popup': { showPopup: noop }, './message-quote': {}, './pasted-pictures': {}, './Timeline': { stepTime: () => '' },
    './user-speaker.ts': { leadName: () => '总指挥', userSpeaker: () => ({ kind: 'owner', who: '我' }) },
  }, { useRef: () => ref });
  t.after(() => view.dispose());
  const asks = () => [{ id: 'a', text: '一个很长的问题', at: 1 }, { id: 'b', text: '补充', at: 2 }];
  view.render('ReplyQuote', { asks: asks(), projectId: 'p' });
  assert.equal(log.reads, 0, 'mounting reads nothing before the browser reports the laid-out quote');
  browser.report();
  const first = log.reads;
  assert.ok(first > 0, 'the first report measures the folded lines');
  for (let index = 0; index < 5; index++) view.render('ReplyQuote', { asks: asks(), projectId: 'p' });
  assert.equal(log.reads, first, 'renders with a new list of the same words read no height');
  assert.equal(browser.made.length, 1, 'and set up no new observer');
  browser.report();
  assert.equal(log.reads, first * 2, 'a new width measures once');
  browser.mutations[0].callback([]); browser.report();
  assert.equal(log.reads, first * 3, 'new words measure once, after the browser lays them out');
  const toggle = view.render('ReplyQuote', { asks: asks(), projectId: 'p' }).result.props.children[1];
  assert.equal(toggle.props.children, '展开', 'the fold still offers 展开 when the words run longer');
});

test('a long message measures its fold only when the browser reports it, and not again for a render with the same words', t => {
  const browser = observers(t), log = { reads: 0 }, box = measuredBox(log), ref = { current: box };
  const view = hookHarness('src/features/reading/PendingPromptEntries.tsx', {
    '@phosphor-icons/react': icons, './i18n': { t: text => text }, './Timeline': {}, './Markdown': { Markdown: noop },
    './file-popup': { showPopup: noop }, './UserAvatar': {}, './message-quote': {}, './pasted-pictures': {}, './room-mentions.ts': {},
  }, { useRef: () => ref });
  t.after(() => view.dispose());
  for (let index = 0; index < 4; index++) view.render('UserText', { text: '第一行\n第二行\n第三行\n第四行' });
  assert.equal(log.reads, 0, 'rendering, mounting and rendering again read no height');
  browser.report();
  assert.equal(log.reads, 2, 'the browser’s report measures it once');
  view.render('UserText', { text: '第一行\n第二行\n第三行\n第四行' });
  assert.equal(log.reads, 2);
  const more = view.render('UserText', { text: '第一行\n第二行\n第三行\n第四行' }).result.props.children[1];
  assert.equal(more.props.children, '展开全文', 'a message that runs longer still offers 展开全文');
  view.render('UserText', { text: '另一段话' });
  assert.equal(log.reads, 2, 'new words wait for the browser to lay them out');
  browser.report();
  assert.equal(log.reads, 4);
});

test('a keyboard step on the overview changes the props of only the cards it lights, a card with a notice included', t => {
  const { appView } = require('./helpers/app-view.cjs');
  stubGlobals(t, { CSS: { escape: value => value }, setTimeout: () => 0, clearTimeout: noop });
  const ProjectCard = () => null, focus = () => {};
  let keydown;
  const projects = Array.from({ length: 4 }, (_, index) => ({ id: `p${index}`, name: `P${index}`, path: `/p${index}`, terminals: [] }));
  const workspace = { projects, settings: { shortcuts: {} }, rolePermissionsNotice: { projectId: 'p3', terminalId: 't3' } };
  const app = appView(t, {
    bridge: { onState(fn) { fn(workspace); return noop; }, acknowledgeRolePermissionsNotice: noop },
    dom: { querySelector: () => null, addEventListener: (name, listener) => { if (name === 'keydown') keydown = listener; } },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: null, focus }) },
    './ProjectPanel': { ProjectCard }, './app-commands': { handleAppShortcut: (_document, event, run) => run(event.action) },
    './grid-navigation': { gridColumns: () => 2, gridNeighbor: (ids, current) => ids[(ids.indexOf(current ?? ids[0]) + 1) % ids.length] },
  });
  const cards = () => app.render().filter(node => node.type === ProjectCard).map(node => node.props);
  const changed = (before, after) => after.map((props, index) => Object.keys(props).some(key => !Object.is(props[key], before[index][key])) && props.project.id);
  let before = cards();
  assert.equal(before[3].roleNotice.projectId, 'p3');
  for (const lit of [['p1'], ['p1', 'p2'], ['p2', 'p3']]) {
    keydown({ action: 'nextProject' });
    const after = cards();
    assert.deepEqual(changed(before, after).filter(Boolean), lit, 'a card the step does not light keeps every prop and skips its render');
    before = after;
  }
});

// The page the expand runs on: every size read and every write, in order.
function motionPage(log) {
  const read = (name, value) => () => { log.push(['read', name]); return value; };
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const writes = name => ({ add: value => log.push(['write', `${name}+${value}`]), remove: value => log.push(['write', `${name}-${value}`]) });
  const style = { setProperty: (key, value) => log.push(['write', `${key}=${value}`]), removeProperty: key => log.push(['write', `-${key}`]) };
  const animations = [];
  const animate = name => (frames, options) => {
    log.push(['write', `animate ${name}`]);
    const animation = { frames, options, finished: new Promise(noop), cancel: () => log.push(['write', `cancel ${name}`]) };
    animations.push(animation); return animation;
  };
  const slot = { getBoundingClientRect: read('slot', rect(240, 40, 960, 700)), getClientRects: read('slot shown', [{}]) };
  const panel = { parentElement: slot, classList: writes('panel'), style, animate: animate('panel'), getBoundingClientRect: read('panel', rect(20, 60, 300, 200)) };
  const other = { getClientRects: read('other shown', []), animate: animate('other') };
  const sidebar = { animate: animate('sidebar') };
  const titlebar = { getBoundingClientRect: read('titlebar', rect(0, 0, 1280, 36)) };
  const dataset = new Proxy({}, {
    set(target, key, value) { log.push(['write', `motion=${value}`]); target[key] = value; return true; },
    deleteProperty(target, key) { log.push(['write', 'motion-']); delete target[key]; return true; },
  });
  const shell = {
    dataset,
    querySelector: selector => selector.startsWith('[data-project-id') ? panel
      : { '.titlebar': titlebar, '.focus-sidebar': sidebar }[selector] ?? null,
    querySelectorAll: () => [slot, other],
  };
  return { shell, animations };
}

test('expanding a card reads every size it starts from in one go, before the flight writes its sizes and animations', t => {
  const log = [];
  let view;
  stubGlobals(t, {
    CSS: { escape: value => value }, ResizeObserver: class { observe() {} disconnect() {} },
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: noop, removeEventListener: noop },
    getComputedStyle: () => { log.push(['read', 'style']); return { visibility: 'visible' }; },
  }, () => view?.dispose());
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts', { './motion': { motionReduced: () => false, observeMotion: () => noop } });
  const page = motionPage(log);
  view.render('useProjectFocusMotion', 'smooth').result.root.current = page.shell;
  view.render('useProjectFocusMotion', 'smooth').result.focus('p');
  log.length = 0;
  view.render('useProjectFocusMotion', 'smooth');
  const kinds = log.map(([kind]) => kind).join(' ');
  assert.match(kinds, /^(write )*(read )+(write ?)+$/, `one run of reads, then writes only: ${log.map(entry => entry.join(':')).join(', ')}`);
  const motion = log.slice(0, log.findIndex(([kind]) => kind === 'read')).map(([, what]) => what);
  assert.deepEqual(motion, ['motion=opening', 'panel+focus-motion-panel'], 'only the marks that move the card go before the reads');
  const [flight] = page.animations;
  assert.deepEqual(flight.frames, [
    { transform: 'translate3d(20px, 60px, 0) scale(0.3125, 0.2857142857142857)' },
    { transform: 'translate3d(240px, 40px, 0) scale(1, 1)' },
  ], 'the flight starts where the card was and lands in its slot, as before');
  assert.equal(flight.options.duration, 720);
  assert.ok(page.animations.some(animation => animation.options.delay === 120), 'the sidebar still slides in');
});

class DomRenderer {
  _rowFactory = {};
  _selectionRenderModel = { clear() {} };
  rows = 0; selections = [];
  renderRows() { this.rows++; }
  handleSelectionChanged(start, end, column) { this.selections.push([start, end, column]); this.renderRows(); }
}
// xterm 6.0's render service, as far as drawing goes: paused while its terminal is off screen, one full draw when it shows again.
class RenderService {
  _isPaused = false; _needsFullRefresh = false; _needsSelectionRefresh = false;
  _selectionState = { start: undefined, end: undefined, columnSelectMode: false };
  constructor(renderer) { this._renderer = { value: renderer }; }
  handleSelectionChanged(start, end, columnSelectMode) {
    Object.assign(this._selectionState, { start, end, columnSelectMode });
    this._renderer.value?.handleSelectionChanged(start, end, columnSelectMode);
  }
  _renderRows() {
    this._renderer.value.renderRows();
    if (!this._needsSelectionRefresh) return;
    const { start, end, columnSelectMode } = this._selectionState;
    this._renderer.value.handleSelectionChanged(start, end, columnSelectMode); this._needsSelectionRefresh = false;
  }
  show(visible) {
    this._isPaused = !visible;
    if (visible && this._needsFullRefresh) { this._needsFullRefresh = false; this._renderRows(); }
  }
}

test('in the DOM renderer a terminal off screen draws no rows for selection redraws, and draws once with its selection when it shows again', () => {
  const { keepDomSelectionCleared } = require('../src/features/terminal/terminal-selection.ts');
  const renderer = new DomRenderer(), service = new RenderService(renderer);
  keepDomSelectionCleared({ _core: { _renderService: service } });
  service.handleSelectionChanged(undefined, undefined, false);
  assert.equal(renderer.rows, 1, 'a terminal on screen redraws as before');
  service.show(false);
  for (let line = 0; line < 200; line++) service.handleSelectionChanged(undefined, undefined, false);
  service.handleSelectionChanged([1, 2], [5, 2], false);
  assert.equal(renderer.rows, 1, 'off screen, scrolling output draws no rows');
  service.show(true);
  assert.deepEqual(renderer.selections.at(-1), [[1, 2], [5, 2], false], 'showing again draws the selection it kept');
  assert.equal(renderer.rows, 3, 'the rows are drawn once more when it shows, with the selection');
  const gpu = { rows: 0, handleSelectionChanged() { this.rows++; } }, drawnOnGpu = new RenderService(gpu);
  keepDomSelectionCleared({ _core: { _renderService: drawnOnGpu } });
  drawnOnGpu.show(false); drawnOnGpu.handleSelectionChanged(undefined, undefined, false);
  assert.equal(gpu.rows, 1, 'the GPU renderer is left as it is');
});

test('the routing card reads the pane only when the browser reports its size, and a list that fits gets no write', async t => {
  const browser = observers(t), log = { reads: 0, writes: [] };
  let overflow = false;
  const pane = { get scrollHeight() { log.reads++; return overflow ? 900 : 400; }, get clientHeight() { log.reads++; return 500; }, children: [{}] };
  const attributes = new Set(), tightened = { current: false }, rows = {
    closest: () => pane,
    removeAttribute: name => { log.writes.push(`-${name}`); attributes.delete(name); },
    toggleAttribute: (name, on) => { log.writes.push(`${name}=${on}`); if (on) attributes.add(name); else attributes.delete(name); return on; },
  };
  const info = { roles: [{ id: 'lead', name: 'lead' }], effective: {}, catalog: [], conductor: true, lead: 'lead' };
  let view;
  stubGlobals(t, { window: { agentrix: { routingSeats: async () => info } } }, () => view?.dispose());
  view = hookHarness('src/features/agents/RoutingKeyCard.tsx', {
    '@phosphor-icons/react': icons, './i18n': { t: text => text }, './routing-command.ts': { modelLabel: () => 'M', routingRoleName: name => name },
    './routing-seats': { displayedSeat: () => ({ model: 'm', effort: 'high' }) },
  }, { useRef: initial => initial === null ? { current: rows } : tightened });
  view.render('RoutingKeyCard', { terminalId: 't', sessionId: 's' });
  await Promise.resolve(); await Promise.resolve();
  for (let index = 0; index < 3; index++) view.render('RoutingKeyCard', { terminalId: 't', sessionId: 's' });
  assert.equal(log.reads, 0, 'showing and rendering the card read nothing');
  browser.report();
  assert.equal(log.reads, 2);
  assert.deepEqual(log.writes, [], 'a list that fits as it is gets no write');
  overflow = true; browser.report();
  assert.ok(attributes.has('data-dense') && attributes.has('data-compact'), 'a pane that overflows still tightens the list');
  overflow = false; browser.report();
  assert.deepEqual([...attributes], [], 'and loosens it again once it fits');
});

test('the message box’s hint reads its room only when the browser reports a size, not in the render that mounts it', t => {
  const browser = observers(t), log = { styles: 0 };
  const node = { clientWidth: 120, parentElement: null };
  let view;
  stubGlobals(t, {
    document: { createElement: () => ({ getContext: () => ({ measureText: text => ({ width: text.length * 10 }) }) }) },
    getComputedStyle: () => { log.styles++; return { font: '14px sans', paddingLeft: '0', paddingRight: '0' }; },
  }, () => view?.dispose());
  view = hookHarness('src/shared/useFittingHint.ts');
  const hints = ['a long hint here', 'short'], box = { current: node };
  for (let index = 0; index < 3; index++) view.render('useFittingHint', box, hints);
  assert.equal(log.styles, 0, 'mounting and rendering read no style');
  browser.report();
  assert.equal(log.styles, 1);
  assert.equal(view.render('useFittingHint', box, hints).result, 'short', 'a hint that does not fit still gives way to the shorter one');
});
