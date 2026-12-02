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
  handleSelectionChanged(start: Point, end: Point, column: boolean): void;
};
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
export function holdHiddenSelectionDraws(service: RenderService | undefined) {
  if (!service || typeof service._isPaused !== 'boolean' || typeof service._needsFullRefresh !== 'boolean'
    || typeof service._needsSelectionRefresh !== 'boolean' || !service._selectionState) return;
  wrapSelectionChange(service, change => function (this: RenderService, start, end, column) {
    if (!this._isPaused || !this._renderer?.value?._rowFactory || !this._selectionState) { change.call(this, start, end, column); return; }
    Object.assign(this._selectionState, { start, end, columnSelectMode: column });
    this._needsSelectionRefresh = true;
    this._needsFullRefresh = true;
  });
}

export function keepDomSelectionCleared(terminal: Terminal) {
  const service = (terminal as unknown as { _core?: { _renderService?: RenderService } })._core?._renderService;
  clearDomSelectionCache(service?._renderer?.value);
  holdHiddenSelectionDraws(service);
}
