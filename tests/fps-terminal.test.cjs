// What a chunk of terminal output costs the window: scrollbar moves, cells read for the marks, and rows drawn for a selection.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/xterm');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { styleTerminal } = require('../src/features/terminal/terminal-styling.ts');
const selection = require('../src/features/terminal/terminal-selection.ts');
const noop = () => {};

// xterm's real parser and buffer, with stand-ins for the parts that need a window: its scrollbar and its render service.
function shell(t) {
  const terminal = new Terminal({ cols: 80, rows: 20, scrollback: 300, allowProposedApi: true }), core = terminal._core;
  t.after(() => terminal.dispose());
  const service = { _isPaused: false, _needsFullRefresh: false, _renderer: { value: {} }, refreshRows: noop, handleCursorMove: noop,
    _handleIntersectionChange: noop };
  // The row each sync left the scrollbar at, and what scrolled from where.
  const viewport = { _renderService: service, _suppressOnScrollHandler: false, syncs: [], scrolls: [], queueSync: noop,
    _sync() { assert.ok(service._renderer.value, 'a disposed terminal is not synced'); this.syncs.push(core.buffer.ydisp); },
    scrollLines(disp) { this.scrolls.push([this.syncs.at(-1), disp]); }, scrollToLine(line) { this.scrolls.push([this.syncs.at(-1), line]); } };
  core._viewport = viewport; core._renderService = service;
  core._bufferService.onScroll(() => viewport._sync());
  const write = text => new Promise(resolve => terminal.write(text, resolve));
  return { terminal, core, service, viewport, write };
}
const lines = (count, from = 0) => Array.from({ length: count }, (_, i) => `\x1b[32m[INFO]\x1b[0m line ${from + i}\r\n`).join('');

test('a chunk of output moves the scrollbar once, to its last line, however many lines it scrolls; a scroll outside it moves it at once', async t => {
  const { terminal, core, viewport, write } = shell(t);
  selection.keepPausedScroll(terminal);
  await write(lines(200));
  assert.deepEqual(viewport.syncs, [core.buffer.ybase]);
  // Chunks that wait together are parsed together, in order; the parser's time slice stands still, so a slow computer does not split them.
  t.mock.method(performance, 'now', () => 0);
  viewport.syncs.length = 0;
  for (let i = 0; i < 5; i++) terminal.write(lines(10, 200 + i * 10));
  await write('');
  assert.deepEqual(viewport.syncs, [core.buffer.ybase]);
  assert.equal(terminal.buffer.active.getLine(terminal.buffer.active.length - 2).translateToString(true), '[INFO] line 249');
  viewport.syncs.length = 0;
  core._bufferService.scrollLines(-3);
  assert.deepEqual(viewport.syncs, [core.buffer.ybase - 3]);
});

test('what scrolls the terminal as a chunk ends counts from where that chunk left the scrollbar; a terminal closed there is left alone', async t => {
  const { terminal, core, service, viewport, write } = shell(t);
  selection.keepPausedScroll(terminal);
  await write(lines(50)); viewport.syncs.length = 0;
  await new Promise(resolve => terminal.write(lines(10), () => { viewport.scrollLines(4); viewport.scrollToLine(7); resolve(); }));
  assert.deepEqual(viewport.scrolls, [[core.buffer.ybase, 4], [core.buffer.ybase, 7]]);
  viewport.syncs.length = 0;
  await new Promise(resolve => terminal.write(lines(10), () => { service._renderer.value = undefined; resolve(); }));
  assert.deepEqual(viewport.syncs, []);
});

// Counts the cells read, and the marks as they stand.
function styled(t, h) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubGlobals(t, { MutationObserver: class { observe() {} disconnect() {} }, window: { setTimeout }, document: { documentElement: {} } });
  const buffer = h.terminal.buffer.active, seen = { cells: 0 }, marks = new Set();
  const { getLine } = Object.getPrototypeOf(buffer);
  buffer.getLine = row => {
    const line = getLine.call(buffer, row), getCell = line?.getCell.bind(line);
    if (line) line.getCell = (...args) => { seen.cells++; return getCell(...args); };
    return line;
  };
  Object.defineProperty(h.terminal, 'buffer', { value: { active: buffer } });
  h.terminal.registerDecoration = ({ marker, x, width }) => {
    const mark = { at: [marker.line, x, width] }; marks.add(mark);
    return { dispose: () => marks.delete(mark) };
  };
  const styling = styleTerminal(h.terminal);
  t.after(() => styling.dispose());
  const scan = () => { seen.cells = 0; t.mock.timers.tick(200); return { ...seen }; };
  return { scan, marks: () => [...marks].map(mark => mark.at) };
}
const writeNow = (terminal, text) => terminal._core.writeSync(text);

test('the marks read few cells of plain output, and still find headings and bullets, and only those', t => {
  const h = shell(t), view = styled(t, h), bold = text => `\x1b[1m${text}\x1b[0m`;
  writeNow(h.terminal, lines(60)); h.terminal._core._onScroll.fire({ position: 0 });
  const { cells } = view.scan();
  // Two cells for a row of text, and all of the empty row the cursor waits on.
  assert.ok(cells <= 2 * h.terminal.rows + h.terminal.cols, `${cells} cells read for ${h.terminal.rows} rows`);
  assert.deepEqual(view.marks(), []);
  writeNow(h.terminal, `\x1b[2J\x1b[H${[bold('Top'), 'text', bold('Not after a blank'), '', bold('A heading'), '  • item', '\x1b[31m•\x1b[0m red', '',
    `${bold('Half')} bold`, '', bold('x'.repeat(61)), '', bold('y'.repeat(60)), '', bold('Z')].join('\r\n')}`);
  h.terminal._core._onScroll.fire({ position: 0 }); view.scan();
  const top = h.terminal.buffer.active.viewportY;
  assert.deepEqual(view.marks().map(([row, ...rest]) => [row - top, ...rest]), [[4, 0, 10], [5, 2, 1], [12, 0, 61]]);
});

test('in the DOM renderer output scrolling on screen draws no rows for a selection there is not', () => {
  class DomRenderer { _rowFactory = {}; _selectionRenderModel = { clear() {} }; drawn = []; handleSelectionChanged(start, end) { this.drawn.push([start, end]); } }
  class Service {
    _isPaused = false; _needsFullRefresh = false; _needsSelectionRefresh = false; _selectionState = {}; _renderer = { value: new DomRenderer() };
    handleSelectionChanged(start, end, columnSelectMode) { Object.assign(this._selectionState, { start, end, columnSelectMode }); this._renderer.value.handleSelectionChanged(start, end); }
  }
  const service = new Service(), { drawn } = service._renderer.value, none = [undefined, undefined], some = [[1, 2], [5, 2]];
  selection.keepDomSelectionCleared({ _core: { _renderService: service } });
  for (let frame = 0; frame < 50; frame++) service.handleSelectionChanged(...none, false);
  assert.equal(drawn.length, 1);
  service.handleSelectionChanged(...some, false); service.handleSelectionChanged(...some, false);
  service.handleSelectionChanged(...none, false); service.handleSelectionChanged(...none, false);
  assert.deepEqual(drawn, [none, some, some, none], 'a selection is drawn, followed and cleared as before');
});
