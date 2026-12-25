const test = require('node:test');
const assert = require('node:assert/strict');
const { terminalTheme, terminalOptions, terminalDecorationColors } = require('../src/features/terminal/terminal-theme.ts');
const { styleTerminal } = require('../src/features/terminal/terminal-styling.ts');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

test('The grey design keeps a clear terminal ground, grey default ink and the ANSI palette', () => {
  assert.deepEqual(terminalTheme(), {
    background: '#00000000', foreground: '#f2f2f2', cursor: '#f2f2f2',
    selectionBackground: '#393939', black: '#252a34', red: '#ff969e',
    green: '#a2ddb8', yellow: '#f2d596', blue: '#a1caff', magenta: '#d0b6f7',
    cyan: '#a0e0e8', white: '#e7eff9', brightBlack: '#b2c2d5', brightRed: '#ffacb2',
    brightGreen: '#a1d8b7', brightYellow: '#f0d297', brightBlue: '#a0caff',
    brightMagenta: '#d0baf2', brightCyan: '#a2e1e7', brightWhite: '#f2f5fa',
    scrollbarSliderBackground: '#3e3e3e88', scrollbarSliderHoverBackground: '#74747488', scrollbarSliderActiveBackground: '#747474cc',
  });
  assert.deepEqual(terminalDecorationColors, { bullet: '#b5b5b5', heading: '#f2f2f2' });
  assert.deepEqual(terminalOptions, { fontWeight: '400', fontWeightBold: '700', minimumContrastRatio: 4.5 });
  // xterm may normalize options; callers must not share a mutable palette.
  const first = terminalTheme(); first.foreground = '#000000';
  assert.equal(terminalTheme().foreground, '#f2f2f2');
});

test('a heading and a bullet are marked in their colours, and the marks go with the terminal', async t => {
  stubGlobals(t, { window: { setTimeout } });
  const decorations = [], markers = [], events = [];
  const lines = ['', 'Heading', '• item'].map((text, row) => ({
    isWrapped: false, translateToString: () => text,
    getCell: col => ({ getWidth: () => 1, getChars: () => text[col] || '', isBold: () => row === 1, isFgDefault: () => true }),
  }));
  const buffer = { type: 'normal', viewportY: 0, baseY: 0, cursorY: 0, getNullCell: () => ({}), getLine: row => lines[row] };
  const subscribe = () => { const event = { dispose() { this.disposed = true; } }; events.push(event); return event; };
  const styling = styleTerminal({
    rows: 3, cols: 12, buffer: { active: buffer }, onWriteParsed: subscribe, onScroll: subscribe, onResize: subscribe,
    registerMarker() { const marker = { isDisposed: false, dispose() { this.isDisposed = true; } }; markers.push(marker); return marker; },
    registerDecoration(options) { const decoration = { ...options, dispose() { this.disposed = true; } }; decorations.push(decoration); return decoration; },
  });
  t.after(() => styling.dispose());
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.deepEqual(decorations.map(item => item.foregroundColor), ['#f2f2f2', '#b5b5b5']);
  styling.dispose();
  assert.ok([...decorations, ...events].every(item => item.disposed)); assert.ok(markers.every(marker => marker.isDisposed));
});
