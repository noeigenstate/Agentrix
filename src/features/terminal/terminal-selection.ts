import type { Terminal } from '@xterm/xterm';

type Point = [number, number] | undefined;
type DomSelection = {
  _rowFactory?: unknown;
  _selectionRenderModel?: { clear(): void };
  handleSelectionChanged(start: Point, end: Point, column: boolean): void;
};
// xterm 6.0's render service: it pauses drawing while its terminal is off screen and draws everything once when it shows again.
type RenderService = {
  _isPaused?: unknown;
  _needsFullRefresh?: boolean;
  _needsSelectionRefresh?: boolean;
  _selectionState?: { start: Point; end: Point; columnSelectMode: boolean };
  _renderer?: { value?: DomSelection };
  _handleIntersectionChange?: (entry: unknown) => void;
  handleSelectionChanged(start: Point, end: Point, column: boolean): void;
};
// xterm 6.0's scrollbar: it takes its height from the canvas the renderer last drew and its position from the buffer.
type Viewport = {
  _renderService?: RenderService;
  _latestYDisp?: number;
  _suppressOnScrollHandler?: unknown;
  _sync?: (ydisp?: number) => void;
  queueSync?: (ydisp?: number) => void;
  scrollLines?: (disp: number) => void;
  scrollToLine?: (line: number, disableSmoothScroll?: boolean) => void;
};
// xterm 6.0's list of writes: one call parses what is due, for up to 12 ms.
type Writes = { _innerWrite?: (lastTime?: number, promiseResult?: boolean) => void };
const patched = new WeakSet<object>();

// Replaces a pinned xterm prototype's handleSelectionChanged once; the guards keep a changed xterm untouched.
function wrapSelectionChange<T extends { handleSelectionChanged(start: Point, end: Point, column: boolean): void }>(
  instance: T, wrap: (change: T['handleSelectionChanged']) => T['handleSelectionChanged'],
) {
  const prototype = Object.getPrototypeOf(instance) as T;
  const change = prototype?.handleSelectionChanged;
  if (!prototype || typeof change !== 'function' || patched.has(prototype)) return;
  patched.add(prototype);
  prototype.handleSelectionChanged = wrap(change);
}

// xterm 6.0's DOM renderer clears the visible selection but keeps its cached range. A later resize
// can paint that old range again. Clear the cache with the selection; preserve active selections.
// Like the WebGL adapter, this is guarded against changes to the pinned renderer's internals.
export function clearDomSelectionCache(renderer: DomSelection | undefined) {
  if (!renderer?._rowFactory || typeof renderer._selectionRenderModel?.clear !== 'function') return;
  wrapSelectionChange(renderer, change => function (this: DomSelection, start, end, column) {
    if (!start || !end) this._selectionRenderModel?.clear();
    change.call(this, start, end, column);
  });
}

// xterm asks its renderer to redraw the selection after every scroll, and the DOM renderer (兼容模式) answers by drawing every row again, even
// while the terminal is off screen and its paused render service draws nothing else. Off screen its characters measure 0 wide, so its width
// cache never fills and each character is measured again: a hidden terminal printing fast kept the whole window busy. While paused, the
// selection is kept and both the rows and the selection are drawn once when the terminal shows again; the GPU renderer is left as it is.
// On screen, no selection drawn after no selection changes nothing: every frame of scrolling output drew its rows twice.
const withoutSelection = new WeakSet<RenderService>();
export function holdHiddenSelectionDraws(service: RenderService | undefined) {
  if (!service || typeof service._isPaused !== 'boolean' || typeof service._needsFullRefresh !== 'boolean'
    || typeof service._needsSelectionRefresh !== 'boolean' || !service._selectionState) return;
  wrapSelectionChange(service, change => function (this: RenderService, start, end, column) {
    const dom = !!this._renderer?.value?._rowFactory && !!this._selectionState, none = !start || !end;
    if (!this._isPaused || !dom) {
      if (dom && none && withoutSelection.has(this)) { Object.assign(this._selectionState!, { start, end, columnSelectMode: column }); return; }
      if (dom && none) withoutSelection.add(this); else withoutSelection.delete(this);
      change.call(this, start, end, column); return;
    }
    withoutSelection.delete(this);
    Object.assign(this._selectionState!, { start, end, columnSelectMode: column });
    this._needsSelectionRefresh = true;
    this._needsFullRefresh = true;
  });
}

// While a terminal is off screen its paused render service keeps the canvas size it last drew, and a resize waits for the terminal to show
// again. A terminal that grows shorter under the reading view still synced its scrollbar with that old, taller canvas: the scrollbar's top
// was held above the bottom, and that held position came back as the reader scrolling up, so the terminal stayed off its bottom for good,
// with either renderer. While paused the scrollbar waits and the whole screen is marked for the draw at the reveal; at the reveal, after the
// waiting resize, it syncs once with the new size; and a sync never reads its own scrollbar move as the reader scrolling.
// xterm also syncs for every line that scrolls, each time writing the scrollbar's styles and starting its fade timer anew: most of what a
// chunk of output cost. While xterm parses, the sync waits for the end of that call, before any key, wheel or frame can come between;
// what scrolls the terminal within the call syncs first, since it counts from where the scrollbar stands.
export function holdPausedScrollSync(viewport: Viewport | undefined, writes?: Writes) {
  const service = viewport?._renderService, sync = viewport?._sync, reveal = service?._handleIntersectionChange;
  if (!viewport || !service || typeof sync !== 'function' || typeof reveal !== 'function' || typeof viewport.queueSync !== 'function'
    || typeof viewport._suppressOnScrollHandler !== 'boolean' || typeof service._isPaused !== 'boolean'
    || typeof service._needsFullRefresh !== 'boolean' || patched.has(viewport)) return;
  patched.add(viewport);
  let syncing = false, suppressed = viewport._suppressOnScrollHandler, parsing = false, due = false;
  Object.defineProperty(viewport, '_suppressOnScrollHandler', {
    configurable: true, get: () => syncing || suppressed, set: (value: boolean) => { suppressed = value; },
  });
  viewport._sync = function (this: Viewport, ydisp?: number) {
    if (service._isPaused) { this._latestYDisp = undefined; service._needsFullRefresh = true; return; }
    if (parsing && ydisp === undefined) { due = true; return; }
    syncing = true;
    try { sync.call(this, ydisp); } finally { syncing = false; }
  };
  service._handleIntersectionChange = function (this: RenderService, entry: unknown) {
    reveal.call(this, entry);
    if (!this._isPaused) viewport.queueSync?.();
  };
  const parse = writes?._innerWrite, { scrollLines, scrollToLine } = viewport;
  if (!writes || typeof parse !== 'function' || typeof scrollLines !== 'function' || typeof scrollToLine !== 'function') return;
  const settle = () => {
    if (!due) return;
    const outer = parsing;
    due = parsing = false;
    // Without a renderer the terminal was disposed by what ran after the write.
    try { if (service._renderer?.value) viewport._sync!(); } finally { parsing = outer; }
  };
  writes._innerWrite = function (this: Writes, ...args) {
    const outer = parsing;
    parsing = true;
    try { parse.apply(this, args); } finally { parsing = outer; if (!outer) settle(); }
  };
  viewport.scrollLines = function (this: Viewport, disp) { settle(); scrollLines.call(this, disp); };
  viewport.scrollToLine = function (this: Viewport, line, disableSmoothScroll) { settle(); scrollToLine.call(this, line, disableSmoothScroll); };
}

type Core = { _viewport?: Viewport; _writeBuffer?: Writes; _renderService?: RenderService };
const coreOf = (terminal: Terminal) => (terminal as unknown as { _core?: Core })._core;

export function keepPausedScroll(terminal: Terminal) {
  const core = coreOf(terminal);
  holdPausedScrollSync(core?._viewport, core?._writeBuffer);
}

export function keepDomSelectionCleared(terminal: Terminal) {
  const service = coreOf(terminal)?._renderService;
  clearDomSelectionCache(service?._renderer?.value);
  holdHiddenSelectionDraws(service);
}
