// The window must not make the page lay itself out again from inside a render: a quote or a long message measures itself only when the browser
// reports its size, an overview step redraws only the cards it changes, an expand reads its sizes in one go, and a terminal off screen in the
// DOM renderer (兼容模式) draws no rows until it shows again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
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
    './file-popup': { showPopup: noop }, './message-quote': {}, './pasted-pictures': {}, './Timeline': { stepTime: () => '' }, './result-round': {},
    './user-speaker.ts': { leadName: () => '总指挥', memberNames: () => [], userSpeaker: () => ({ kind: 'owner', who: '我' }) },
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
    './file-popup': { showPopup: noop }, './UserAvatar': {}, './message-quote': {}, './pasted-pictures': {}, './room-mentions.ts': {}, './time': {},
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
  const flight = new Proxy({}, {
    set(target, key, value) { log.push(['write', `panel+${key}`]); target[key] = value; return true; },
    deleteProperty(target, key) { log.push(['write', `panel-${key}`]); delete target[key]; return true; },
  });
  const panel = { parentElement: slot, classList: writes('panel'), dataset: flight, style, animate: animate('panel'), getBoundingClientRect: read('panel', rect(20, 60, 300, 200)) };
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
  view = hookHarness('src/features/workspace/useProjectFocusMotion.ts', { './motion': { motionReduced: () => false, observeMotion: () => noop }, './held-turns.ts': { holdTurns: () => noop, spread: () => noop } });
  const page = motionPage(log);
  view.render('useProjectFocusMotion', 'smooth').result.root.current = page.shell;
  view.render('useProjectFocusMotion', 'smooth').result.focus('p');
  log.length = 0;
  view.render('useProjectFocusMotion', 'smooth');
  const kinds = log.map(([kind]) => kind).join(' ');
  assert.match(kinds, /^(write )*(read )+(write ?)+$/, `one run of reads, then writes only: ${log.map(entry => entry.join(':')).join(', ')}`);
  const motion = log.slice(0, log.findIndex(([kind]) => kind === 'read')).map(([, what]) => what);
  // The card is lifted after the reads, with its size: lifted first, it was laid out once more without one (its slot's size is fixed by the grid).
  assert.deepEqual(motion, ['motion=opening'], 'only the shell mark goes before the reads');
  const [flight] = page.animations;
  assert.deepEqual(flight.frames, [
    { transform: 'translate3d(20px, 60px, 0) scale(0.3125, 0.2857142857142857)' },
    { transform: 'translate3d(240px, 40px, 0) scale(1, 1)' },
  ], 'the flight starts where the card was and lands in its slot, as before');
  assert.equal(flight.options.duration, 240);
  assert.ok(page.animations.some(animation => animation.options.delay === 60), 'the sidebar still slides in');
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

// xterm 6.0's scrollbar and the parts of the terminal it reads, as far as syncing goes: the scrollbar holds its top inside its room and
// reports every move; the viewport syncs it with the canvas the renderer last drew and reads a move it did not make as the reader scrolling.
class ScrollBar {
  height = 0; scrollHeight = 0; scrollTop = 0; listeners = [];
  onScroll(listener) { this.listeners.push(listener); }
  move(scrollTop) {
    const top = Math.max(0, Math.min(scrollTop, this.scrollHeight - this.height));
    if (top === this.scrollTop) return;
    this.scrollTop = top; this.listeners.forEach(listener => listener({ scrollTop: top }));
  }
  setScrollDimensions({ height, scrollHeight }) { Object.assign(this, { height, scrollHeight }); this.move(this.scrollTop); }
  setScrollPosition({ scrollTop }) { this.move(scrollTop); }
}
const CELL = 10;
class PausingService {
  _isPaused = false; _needsFullRefresh = false; frames = []; canvasRows; waiting = null;
  _pausedResizeTask = { flush: () => { if (this.waiting !== null) { this.canvasRows = this.waiting; this.waiting = null; } } };
  constructor(renderer, rows) { this._renderer = { value: renderer }; this.canvasRows = rows; }
  get dimensions() { return { css: { canvas: { height: this.canvasRows * CELL }, cell: { height: CELL } } }; }
  addRefreshCallback(callback) { this.frames.push(callback); return this.frames.length; }
  handleResize(rows) { if (this._isPaused) { this.waiting = rows; this._needsFullRefresh = true; } else this.canvasRows = rows; }
  _handleIntersectionChange(entry) {
    this._isPaused = !entry.isIntersecting;
    if (!this._isPaused && this._needsFullRefresh) { this._pausedResizeTask.flush(); this._needsFullRefresh = false; }
  }
  frame() { for (const callback of this.frames.splice(0)) callback(); }
}
class Viewport {
  _latestYDisp = undefined; _isSyncing = false; _isHandlingScroll = false; _suppressOnScrollHandler = false; _queued = undefined;
  scrolls = [];
  constructor(service, buffer) {
    Object.assign(this, { _renderService: service, buffer, _scrollableElement: new ScrollBar() });
    this._scrollableElement.onScroll(event => this._handleScroll(event));
  }
  queueSync(ydisp) {
    if (ydisp !== undefined) this._latestYDisp = ydisp;
    if (this._queued !== undefined) return;
    this._queued = this._renderService.addRefreshCallback(() => { this._queued = undefined; this._sync(this._latestYDisp); });
  }
  _sync(ydisp = this.buffer.ydisp) {
    if (!this._renderService || this._isSyncing) return;
    this._isSyncing = true;
    const { canvas, cell } = this._renderService.dimensions.css;
    this._suppressOnScrollHandler = true;
    this._scrollableElement.setScrollDimensions({ height: canvas.height, scrollHeight: cell.height * this.buffer.lines });
    this._suppressOnScrollHandler = false;
    if (ydisp !== this._latestYDisp) this._scrollableElement.setScrollPosition({ scrollTop: ydisp * cell.height });
    this._isSyncing = false;
  }
  _handleScroll(event) {
    if (this._isHandlingScroll || this._suppressOnScrollHandler) return;
    this._isHandlingScroll = true;
    const row = Math.round(event.scrollTop / CELL), diff = row - this.buffer.ydisp;
    if (diff !== 0) {
      this._latestYDisp = row; this.scrolls.push(diff);
      this.buffer.ydisp = Math.max(0, Math.min(this.buffer.ybase, this.buffer.ydisp + diff)); this._sync();
    }
    this._isHandlingScroll = false;
  }
}
// One terminal at its bottom: output scrolls the buffer and syncs at once, a resize syncs on the next frame.
function pausingTerminal(renderer) {
  const buffer = { lines: 100, rows: 40, ybase: 60, ydisp: 60 };
  const service = new PausingService(renderer, buffer.rows), viewport = new Viewport(service, buffer);
  const atBottom = () => buffer.ydisp === buffer.ybase;
  const terminal = {
    buffer, service, viewport, atBottom,
    output(lines) { const follow = atBottom(); buffer.lines += lines; buffer.ybase = buffer.lines - buffer.rows; if (follow) buffer.ydisp = buffer.ybase; viewport._sync(); },
    resize(rows) { Object.assign(buffer, { rows, ybase: buffer.lines - rows, ydisp: buffer.lines - rows }); service.handleResize(rows); viewport.queueSync(); },
    show(visible) { service._handleIntersectionChange({ isIntersecting: visible }); },
  };
  viewport._sync(); service.frame();
  return terminal;
}

test('a terminal that grows shorter off screen stays at its bottom, and its scrollbar syncs with the new height when it shows again', () => {
  const { keepPausedScroll } = require('../src/features/terminal/terminal-selection.ts');
  for (const [name, renderer] of [['DOM', new DomRenderer()], ['GPU', { handleSelectionChanged() {} }]]) {
    const terminal = pausingTerminal(renderer), { buffer, service, viewport } = terminal;
    keepPausedScroll({ _core: { _viewport: viewport } });
    assert.equal(viewport._scrollableElement.scrollTop, 600, `${name}: on screen the scrollbar sits at the bottom`);
    terminal.show(false);
    terminal.resize(20); service.frame();
    for (let line = 0; line < 5; line++) terminal.output(1);
    service.frame();
    assert.deepEqual(viewport.scrolls, [], `${name}: a paused sync never turns into the reader scrolling up`);
    assert.ok(terminal.atBottom(), `${name}: the buffer stays at its bottom while covered: ${JSON.stringify(buffer)}`);
    assert.equal(viewport._scrollableElement.height, 400, `${name}: the scrollbar waits for the reveal instead of syncing with the old canvas`);
    terminal.show(true);
    assert.equal(service.canvasRows, 20, `${name}: the reveal runs the waiting resize first`);
    service.frame();
    assert.equal(viewport._scrollableElement.height, 200, `${name}: then the scrollbar takes the new height`);
    assert.equal(viewport._scrollableElement.scrollTop, buffer.ydisp * CELL, `${name}: and sits at the bottom`);
    terminal.output(3);
    assert.ok(terminal.atBottom(), `${name}: later output keeps following the bottom`);
    assert.equal(viewport._scrollableElement.scrollTop, buffer.ybase * CELL);
    service.canvasRows = 40; terminal.output(25); service.canvasRows = 20;
    assert.deepEqual(viewport.scrolls, [], `${name}: on screen too, a sync whose position the scrollbar holds back is not read as scrolling`);
    assert.ok(terminal.atBottom());
    terminal.output(1);
    assert.equal(viewport._scrollableElement.scrollTop, buffer.ybase * CELL);
    viewport._scrollableElement.setScrollPosition({ scrollTop: 0 });
    assert.equal(buffer.ydisp, 0, `${name}: the reader still scrolls with the scrollbar`);
    assert.deepEqual(viewport.scrolls, [-buffer.ybase]);
  }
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
  const frames = [], flush = () => frames.splice(0).forEach(run => run?.());
  stubGlobals(t, {
    window: { agentrix: { routingSeats: async () => info } },
    requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: id => { if (id) frames[id - 1] = null; },
  }, () => view?.dispose());
  view = hookHarness('src/features/agents/RoutingKeyCard.tsx', {
    '@phosphor-icons/react': icons, './i18n': { t: text => text }, './routing-command.ts': { modelLabel: () => 'M', routingRoleName: name => name },
    './routing-seats': { displayedSeat: () => ({ model: 'm', effort: 'high' }) },
  }, { useRef: initial => initial === null ? { current: rows } : tightened });
  view.render('RoutingKeyCard', { terminalId: 't', sessionId: 's' });
  await Promise.resolve(); await Promise.resolve();
  for (let index = 0; index < 3; index++) view.render('RoutingKeyCard', { terminalId: 't', sessionId: 's' });
  assert.equal(log.reads, 0, 'showing and rendering the card read nothing');
  browser.report(); browser.report();
  assert.equal(log.reads, 0, 'a report only asks for the next frame');
  flush();
  assert.equal(log.reads, 2, 'two reports before a frame measure once');
  assert.deepEqual(log.writes, [], 'a list that fits as it is gets no write');
  overflow = true; browser.report(); flush();
  assert.ok(attributes.has('data-dense') && attributes.has('data-compact'), 'a pane that overflows still tightens the list');
  overflow = false; browser.report(); flush();
  assert.deepEqual([...attributes], [], 'and loosens it again once it fits');
  const reads = log.reads;
  browser.report(); view.dispose(); flush();
  assert.equal(log.reads, reads, 'a frame asked for before the card goes away never runs');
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

test('a project gone back to fits its routing list as it was, with no size read; other words or sizes are measured, and a size not reported twice is not kept', async t => {
  const log = { reads: 0 }, frames = [], live = new Set();
  const above = { height: 300 }, card = { textContent: 'lead M high', get offsetTop() { log.reads++; return above.height; } };
  let size = 500;
  const mounted = [], mount = async terminalId => {
    const attributes = new Set(), rows = { closest: name => name === '.activity-pane' ? pane : card, hasAttribute: name => attributes.has(name),
      removeAttribute: name => attributes.delete(name), toggleAttribute: (name, on) => { if (on) attributes.add(name); else attributes.delete(name); return on; } };
    const pane = { children: [above, card], get clientHeight() { log.reads++; return size; }, get clientWidth() { log.reads++; return 300; },
      get scrollHeight() { log.reads++; return Math.max(size, above.height + (attributes.has('data-compact') ? 150 : 240)); } };
    const view = hookHarness('src/features/agents/RoutingKeyCard.tsx', {
      '@phosphor-icons/react': icons, './i18n': { t: text => text }, './routing-command.ts': { modelLabel: () => 'M', routingRoleName: name => name },
      './routing-seats': { displayedSeat: () => ({ model: 'm', effort: 'high' }) },
    }, { useRef: initial => ({ current: initial === null ? rows : initial }) });
    mounted.push(view);
    return { view, attributes, pane };
  };
  // One view, taken off and drawn again as a switch does: the module, and so what it keeps, is the same one.
  const first = await mount('t'), { view, attributes, pane } = first;
  const heights = target => target === pane ? size : target === above ? above.height : attributes.has('data-compact') ? 150 : 240;
  class ResizeObserver {
    constructor(callback) { this.callback = callback; this.targets = new Set(); live.add(this); }
    observe(target) { this.targets.add(target); } disconnect() { this.targets.clear(); }
  }
  const report = () => {
    for (const { callback, targets } of [...live]) if (targets.size) callback([...targets].map(target => ({ target, contentRect: { width: 300, height: heights(target) } })));
    frames.splice(0).forEach(run => run());
  };
  const info = () => ({ roles: [{ id: 'lead', name: 'lead' }], effective: {}, catalog: [], conductor: true, lead: 'lead' });
  stubGlobals(t, { ResizeObserver, MutationObserver: class { observe() {} disconnect() {} }, document: { documentElement: { lang: 'zh' } },
    window: { agentrix: { routingSeats: async () => info() } }, requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop }, () => mounted.forEach(item => item.dispose()));
  const show = async sessionId => {
    attributes.clear(); live.clear(); log.reads = 0;
    view.render('RoutingKeyCard', { projectId: sessionId, terminalId: sessionId, sessionId });
    for (let round = 0; round < 6; round++) await Promise.resolve();
    view.render('RoutingKeyCard', { projectId: sessionId, terminalId: sessionId, sessionId });
  };
  await show('a'); report();
  assert.ok(log.reads > 0 && attributes.has('data-compact'), 'the first time it is measured, and tightened');
  report();
  await show('b'); report();
  assert.deepEqual([log.reads, [...attributes]], [0, ['data-dense', 'data-compact']], 'the same list in the same room is fitted unread');
  card.textContent = 'lead M low'; await show('c'); report();
  assert.ok(log.reads > 0, 'other words are measured');
  log.reads = 0; size = 560; report();
  assert.ok(log.reads > 0, 'and so is another height');
  assert.deepEqual([...attributes], [], 'which has room for the loose list');
  // The pane grew between a report and its frame: what was measured then is not kept for the size reported.
  size = 520; card.textContent = 'lead M max'; await show('d');
  for (const { callback, targets } of [...live]) if (targets.size) callback([...targets].map(target => ({ target, contentRect: { width: 300, height: heights(target) } })));
  size = 700; frames.splice(0).forEach(run => run()); report();
  size = 520; await show('e'); report();
  assert.ok(attributes.has('data-compact'), 'the size reported first still gets its own fit');
});

test('the box of an opened card takes the focus once the browser has laid it out, a key before that at once, and never from a focus given elsewhere meanwhile', t => {
  const browser = observers(t), window = new EventTarget(), focused = [], box = { focus: () => { focused.push('box'); document.activeElement = box; } };
  stubGlobals(t, { window, document: { activeElement: null } });
  const stands = Object.fromEntries(['useFittingHint', 'action-text', 'ConversationFeed', 'feed-parts', 'voice-input', 'VoiceButton', 'VoiceUndoBar', 'NativeRequestCard', 'NativePanel',
    'NewConversationAsk',
    'NativeToast', 'NativeCutOff'].map(name => [`./${name}`, {}]));
  const { focusLaidOut } = rendererLoader({ '@phosphor-icons/react': icons, './i18n': { t: text => text }, ...stands },
    /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/native-session/NativeSessionView.tsx');
  const open = () => { document.activeElement = null; focused.length = 0; return focusLaidOut({ current: box }); };
  open(); assert.deepEqual(focused, [], 'nothing is laid out by the commit');
  browser.report(); browser.report(); window.dispatchEvent(new Event('keydown'));
  assert.deepEqual(focused, ['box'], 'once');
  open(); window.dispatchEvent(new Event('keydown')); assert.deepEqual(focused, ['box'], 'the first key lands in it');
  browser.report(); assert.equal(focused.length, 1);
  open(); window.dispatchEvent(new Event('focusin')); browser.report(); assert.deepEqual(focused, [], 'the owner went elsewhere');
  open()(); browser.report(); window.dispatchEvent(new Event('keydown')); assert.deepEqual(focused, [], 'the card closed first');
  document.activeElement = box; assert.equal(focusLaidOut({ current: box }), undefined, 'a box that has it is left alone');
});
