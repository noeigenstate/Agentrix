const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const jsx = require('react/jsx-runtime');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { readCss } = require('./helpers/css-rules.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const root = path.resolve(__dirname, '..');
const covered = '.terminal-split-body[data-reading="true"] > .terminal-host';

test('a terminal covered by the native view takes its drawn screen out of layout and keeps its host measurable', () => {
  const css = readCss('src/features/reading/reading.css');
  // xterm pauses its renderer only when an IntersectionObserver finds .xterm-screen out of view; visibility is ignored.
  assert.equal(css.rule(`${covered} .xterm-screen`)?.display, 'none');
  for (const { selectors, property, value } of css.declarations) {
    for (const selector of selectors) {
      if (selector.includes('.xterm-screen')) assert.ok(selector.startsWith(`${covered} `), `${selector} reaches only the covered host`);
      if (/\.terminal-host$/.test(selector) && property === 'display') assert.notEqual(value, 'none', `${selector} keeps the host's size for fitting`);
    }
  }
});

// A TerminalPane with a stand-in xterm whose host sits in an app shell, recording fits, timers and the shell's observers.
function motionHarness(t) {
  const noop = () => {}, disposable = { dispose: noop };
  const fits = [], frames = [], timers = [], resizes = [], mutations = [];
  const node = (className, parentElement = null) => ({
    className, parentElement, attributes: new Map(), clientWidth: 800, clientHeight: 400, addEventListener: noop, removeEventListener: noop,
    setAttribute(name, value) { this.attributes.set(name, value); }, removeAttribute(name) { this.attributes.delete(name); },
    hasAttribute(name) { return this.attributes.has(name); }, contains: () => false,
    closest(selector) {
      const attribute = /^\[(.+)\]$/.exec(selector)?.[1];
      for (let target = this; target; target = target.parentElement) if (attribute ? target.hasAttribute(attribute) : `.${target.className}` === selector) return target;
      return null;
    },
  });
  const shell = node('app-shell'), host = node('terminal-host', node('terminal-split-body', shell));
  class Resize { constructor(callback) { resizes.push(callback); } observe() {} disconnect() {} }
  class Mutation {
    constructor(callback) { this.callback = callback; this.targets = []; mutations.push(this); }
    observe(target, options) { this.targets.push({ target, options }); }
    disconnect() { this.targets = []; }
  }
  const globals = {
    document: { body: node('body'), activeElement: null, documentElement: { dataset: {} } },
    window: { setTimeout: callback => timers.push(callback), agentrix: {
      onTerminalData: () => noop, onTerminalPaste: () => noop, terminalFocus: noop,
      attachTerminal: async () => ({ ok: true, value: { sessionId: 'session', seq: 0, data: '' } }),
    } },
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame: noop, MutationObserver: Mutation, ResizeObserver: Resize,
  };
  const descriptors = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  class Terminal {
    constructor(options) { this.options = options; this.parser = { registerOscHandler: () => disposable }; }
    open(parent) { this.element = node('xterm', parent); this.textarea = node('xterm-helper-textarea', this.element); }
    registerLinkProvider() { return disposable; }
    onData() { return disposable; }
    onSelectionChange() { return disposable; }
    onResize() { return disposable; }
    attachCustomKeyEventHandler() {}
    write() {}
    dispose() {}
  }
  const harness = hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = host; return jsx.jsx(type, props); } },
    '@xterm/xterm': { Terminal }, '@xterm/xterm/css/xterm.css': {},
    './terminal-widths.ts': { setTerminalWidths: noop },
    './terminal-fit': { fitTerminal: terminal => fits.push(terminal) },
    './terminal-links': { createTerminalLinkProvider: noop }, './terminal-styling': { styleTerminal: () => disposable },
    './terminal-theme': { terminalOptions: { fontWeight: 400 }, terminalTheme: noop },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'dom', useTerminalRenderer: () => 'dom' },
    './terminal-font': { terminalFontFamily: () => 'monospace' },
    './i18n': { t: text => text }, './platform': { isMac: false, isWindows: false },
  });
  let disposed = false;
  const dispose = () => { if (!disposed) { disposed = true; harness.dispose(); } };
  t.after(() => {
    dispose();
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  });
  harness.render('TerminalPane', { id: 'terminal', sessionId: 'session', fontSize: 14, focused: false, onError: assert.fail, onOpenLink: noop });
  const drain = list => { for (const callback of list.splice(0)) callback(); };
  drain(frames); fits.length = 0;
  // The browser reports a size change, and 80 ms later the pane settles.
  const settle = () => { resizes.forEach(callback => callback()); drain(timers); };
  const shellObservers = () => mutations.filter(observer => observer.targets.some(({ target }) => target === shell));
  const marker = value => {
    if (value === null) shell.removeAttribute('data-focus-motion'); else shell.setAttribute('data-focus-motion', value);
    shellObservers().forEach(observer => observer.callback([{ attributeName: 'data-focus-motion' }]));
  };
  return { fits, host, settle, marker, shellObservers, dispose };
}

test('an expand or collapse in flight defers the fit until its marker clears, then fits once', t => {
  const h = motionHarness(t);
  h.marker('opening');
  h.settle();
  assert.equal(h.fits.length, 0, 'no fit while the panel moves');
  assert.ok(h.host.hasAttribute('data-fit-pending'), 'the pane still reports a fit to come');
  h.settle();
  h.marker('closing');
  assert.equal(h.fits.length, 0, 'a reversed flight keeps waiting');
  assert.equal(h.shellObservers().length, 1, 'one watcher however many size changes arrive');
  h.marker(null);
  assert.equal(h.fits.length, 1, 'one fit when the marker clears');
  assert.ok(!h.host.hasAttribute('data-fit-pending'));
  assert.equal(h.shellObservers().length, 0, 'the watcher ends with the flight');
  h.marker(null);
  assert.equal(h.fits.length, 1, 'nothing more after the flight');
  h.settle();
  assert.equal(h.fits.length, 2, 'at rest a size change still fits after it settles');
});

test('a pane closed while a flight is still running stops watching the shell', t => {
  const h = motionHarness(t);
  h.marker('opening'); h.settle();
  assert.equal(h.shellObservers().length, 1);
  h.dispose();
  assert.equal(h.shellObservers().length, 0);
  h.marker(null);
  assert.equal(h.fits.length, 0);
});

// Real xterm, real styles and the browser's IntersectionObserver; Electron and real sessions are never opened.
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

const browserTest = { skip: !githubActions(process.env) ? 'Browser GUI tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };

// One page with a TerminalPane started under its reading view, drawn by the chosen renderer through the app's own renderer switch.
async function coveredPane(t, renderer) {
  const { chromium } = require('playwright-core');
  const sources = Object.fromEntries([
    ['react', 'react/cjs/react.production.js'], ['react/jsx-runtime', 'react/cjs/react-jsx-runtime.production.js'],
    ['react-dom', 'react-dom/cjs/react-dom.production.js'], ['react-dom/client', 'react-dom/cjs/react-dom-client.production.js'],
    ['scheduler', 'scheduler/cjs/scheduler.production.js'],
  ].map(([name, filename]) => [name, fs.readFileSync(path.join(root, 'node_modules', filename), 'utf8')]));
  for (const file of ['TerminalPane.tsx', 'terminal-fit.ts', 'terminal-renderer.ts', 'terminal-selection.ts', 'terminal-measure.ts', 'terminal-shown.ts']) {
    sources[file.replace(/\.tsx?$/, '')] = ts.transpileModule(fs.readFileSync(path.join(root, 'src/features/terminal', file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    }).outputText;
  }
  // Headless Chromium offers WebGL only through its software rasterizer.
  const launch = { executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale, args: ['--enable-unsafe-swiftshader'] };
  const browser = await chromium.launch(launch);
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1024, height: 1100 } });
  page.setDefaultTimeout(30000 * timeoutScale);
  page.on('pageerror', error => t.diagnostic(`page error: ${error.stack}`));
  // A secure page, as the app's own agentrix:// page is: a blank one has no crypto.randomUUID, which names the terminal's view.
  const body = '<div class="terminal-split-body" data-reading="true" style="position:relative;width:1000px;height:600px"></div>';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body }));
  await page.goto('https://app.test/');
  await page.addStyleTag({ path: path.join(root, 'node_modules/@xterm/xterm/css/xterm.css') });
  await page.addStyleTag({ path: path.join(root, 'src/features/reading/reading.css') });
  await page.addStyleTag({ content: '.terminal-host,.xterm { width:100%; height:100%; overflow:hidden; }' });
  await page.addScriptTag({ path: path.join(root, 'node_modules/@xterm/xterm/lib/xterm.js') });
  await page.addScriptTag({ path: path.join(root, 'node_modules/@xterm/addon-webgl/lib/addon-webgl.js') });
  await page.evaluate(({ sources, renderer }) => {
    const noop = () => {}, disposable = { dispose: noop }, modules = new Map();
    // size and resizes: the PTY's, as main keeps them. drawn: the screen once the history is parsed.
    // sent: what reached the PTY.
    const fixture = window.fixture = { draws: [], parsed: [], sent: [], seq: 1, size: { cols: 90, rows: 22 }, resizes: [], history: 'started while covered\r\n' };
    // The paused resize waits for the reveal instead of an idle slot, as on a busy renderer.
    window.requestIdleCallback = () => 1; window.cancelIdleCallback = noop;
    const stubs = {
      '@xterm/xterm': { Terminal: class extends window.Terminal {
        open(parent) {
          super.open(parent); fixture.terminal = this;
          const service = this._core._renderService, render = service._renderRows.bind(service);
          service._renderRows = (start, end) => { fixture.draws.push({ start, end }); render(start, end); };
        }
      } }, '@xterm/addon-webgl': { WebglAddon: window.WebglAddon.WebglAddon },
      'terminal-widths': { setTerminalWidths: noop }, 'terminal-links': { createTerminalLinkProvider: noop }, 'terminal-styling': { styleTerminal: () => disposable },
      'terminal-theme': { terminalOptions: { fontWeight: 400 }, terminalTheme: () => ({}) },
      'terminal-font': { terminalFontFamily: () => 'monospace' }, 'i18n': { t: text => text }, 'platform': { isWindows: false, isMac: false },
    };
    const load = name => {
      if (name.endsWith('.css')) return {};
      const key = name.startsWith('.') ? name.split('/').at(-1).replace(/\.tsx?$/, '') : name;
      if (Object.hasOwn(stubs, key)) return stubs[key];
      if (!modules.has(key)) {
        const module = { exports: {} }; modules.set(key, module);
        new Function('require', 'module', 'exports', sources[key])(load, module, module.exports);
      }
      return modules.get(key).exports;
    };
    // Main's side: each text or key in the order it was made, a text still to come named by its paste.
    const line = [], write = (_id, data, _reply, _session, pasteId) => {
      if (pasteId) Object.assign(line.find(item => item.pasteId === pasteId), { data }); else line.push({ data });
      while (line[0]?.data !== undefined) { const { data, done } = line.shift(); if (data) fixture.sent.push(data); done?.(!!data); }
    };
    window.agentrix = {
      onTerminalData: listener => { fixture.receive = listener; return noop; }, onTerminalSize: listener => { fixture.resized = listener; return noop; },
      onTerminalPaste: () => noop, terminalFocus: noop, writeTerminal: write, detachTerminal: noop, syncTerminal: async () => true,
      holdTerminal: (_id, _view, pasteId) => new Promise(done => line.push({ pasteId, done })),
      resizeTerminal: async (_id, cols, rows) => {
        fixture.size = { cols, rows }; fixture.resizes.push([cols, rows]);
        fixture.resized({ id: 'terminal', sessionId: 'session', seq: ++fixture.seq, cols, rows });
        return true;
      },
      attachTerminal: async (_id, view) => {
        if (view) fixture.view = view;
        return { ok: true, value: { sessionId: 'session', seq: fixture.seq, data: fixture.history, first: true, ...fixture.size } };
      },
      terminalSnapshotParsed: (_id, view) => {
        const { cols, rows, buffer: { active } } = fixture.terminal;
        fixture.drawn = { cols, rows, x: active.cursorX, y: active.cursorY, resizes: fixture.resizes.length };
        fixture.parsed.push([view.viewId, 'snapshot']);
      },
      terminalPacketParsed: (_id, view, seq) => fixture.parsed.push([view.viewId, seq]),
    };
    load('terminal-renderer').setTerminalRenderer(renderer);
    fixture.rows = () => [...document.querySelectorAll('.xterm-rows > div')].map(row => row.textContent).join('\n');
    fixture.write = text => new Promise(resolve => fixture.terminal.write(text, resolve));
    // A live packet from main, which waits for this view to say it is parsed.
    fixture.print = data => {
      fixture.receive({ id: 'terminal', sessionId: 'session', seq: ++fixture.seq, data, replyView: fixture.view.viewId, needsAck: true });
      return fixture.write('');
    };
    fixture.frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    fixture.gpu = () => !fixture.terminal._core._renderService._renderer.value._rowFactory;
    fixture.atBottom = () => fixture.terminal.buffer.active.viewportY === fixture.terminal.buffer.active.baseY;
    const React = load('react'), { flushSync } = load('react-dom');
    const app = load('react-dom/client').createRoot(document.querySelector('.terminal-split-body'));
    let mounts = 0;
    fixture.mount = () => flushSync(() => app.render(React.createElement(load('TerminalPane').TerminalPane, {
      key: ++mounts, id: 'terminal', sessionId: 'session', fontSize: 12, focused: false, onError: message => { throw new Error(message); }, onOpenLink: noop,
    })));
    fixture.mount();
  }, { sources, renderer });

  // Started under the native view: the renderer pauses, and the pane still fits the host's room.
  await page.waitForFunction(() => {
    const terminal = window.fixture.terminal, cell = terminal?._core._renderService.dimensions.css.cell;
    return cell?.width > 0 && terminal._core._renderService._isPaused && !document.querySelector('[data-fit-pending]')
      && terminal.cols === Math.floor((1000 - 14) / cell.width) && terminal.rows === Math.floor(600 / cell.height);
  });
  return page;
}

test('a covered terminal fits and draws nothing, and uncovering repaints every row', browserTest, async t => {
  const page = await coveredPane(t, 'dom');
  const coveredDraws = async text => page.evaluate(async text => {
    await window.fixture.frames();
    const before = window.fixture.draws.length;
    await window.fixture.print(text); await window.fixture.frames();
    return { draws: window.fixture.draws.length - before, shown: window.fixture.rows().includes(text.trim()) };
  }, text);
  assert.deepEqual(await coveredDraws('output while covered\r\n'), { draws: 0, shown: false }, 'covered output is not drawn');
  const { viewId, parsed, seq } = await page.evaluate(() => ({ viewId: window.fixture.view.viewId, parsed: window.fixture.parsed, seq: window.fixture.seq }));
  assert.ok(viewId);
  assert.deepEqual(parsed, [[viewId, 'snapshot'], [viewId, seq]], 'a covered terminal still joins as a view and reports what it parsed');

  // Back to the terminal: one repaint of every row brings what came while covered.
  const rows = await page.evaluate(() => { window.fixture.draws.length = 0; document.querySelector('.terminal-split-body').dataset.reading = 'false'; return window.fixture.terminal.rows; });
  await page.waitForFunction(() => !window.fixture.terminal._core._renderService._isPaused && window.fixture.rows().includes('output while covered'));
  const draws = await page.evaluate(() => window.fixture.draws);
  assert.ok(draws.some(({ start, end }) => start === 0 && end === rows - 1), JSON.stringify({ rows, draws }));
  assert.ok(await page.evaluate(() => window.fixture.rows().includes('started while covered')), 'the earliest output is repainted too');
});

test('a terminal draws its history at its PTY’s size before it fits the pane, so after a reload typing follows the prompt', browserTest, async t => {
  const page = await coveredPane(t, 'dom');
  const { started, reloaded } = await page.evaluate(async () => {
    const { fixture } = window, { cols, rows } = fixture.size;
    const started = { drawn: fixture.drawn, resizes: fixture.resizes.splice(0), fitted: [fixture.terminal.cols, fixture.terminal.rows] };
    // ConPTY names the cell it writes to: a full row, then the prompt on the last one.
    fixture.history = 'x'.repeat(cols) + '\x1b[' + rows + ';1HPS> ';
    fixture.mount(); await fixture.frames();
    await fixture.print('\x1b[' + rows + ';5Hecho hi');
    const { active } = fixture.terminal.buffer;
    return { started, reloaded: { size: [cols, rows], drawn: fixture.drawn, resizes: fixture.resizes, cursor: [active.cursorX, active.cursorY],
      text: Array.from({ length: active.length }, (_, row) => active.getLine(row).translateToString(true)) } };
  });
  assert.deepEqual(started.drawn, { cols: 90, rows: 22, x: 0, y: 1, resizes: 0 }, 'the PTY keeps its size until its history is drawn');
  assert.deepEqual(started.resizes, [started.fitted], 'then it takes the pane’s, once');
  const [cols, rows] = reloaded.size;
  assert.deepEqual(reloaded.drawn, { cols, rows, x: 4, y: rows - 1, resizes: 0 });
  assert.deepEqual(reloaded.resizes, [reloaded.size], 'a pane of the same size asks for it once, after its history is drawn: main keeps that from the PTY');
  assert.deepEqual(reloaded.text, ['x'.repeat(cols), ...Array(rows - 2).fill(''), 'PS> echo hi']);
  assert.deepEqual(reloaded.cursor, [11, rows - 1]);
});

test('a terminal reloaded in a hidden pane draws its history at its PTY’s size, and shown it is as the PTY drew it', browserTest, async t => {
  const page = await coveredPane(t, 'dom');
  const hidden = await page.evaluate(async () => {
    const { fixture } = window, { cols, rows } = fixture.size;
    fixture.resizes.length = 0; fixture.drawn = null;
    fixture.history = 'x'.repeat(cols) + '\x1b[' + rows + ';1HPS> ';
    document.querySelector('.terminal-split-body').style.display = 'none';
    fixture.mount(); await fixture.frames(); await fixture.write('');
    return { size: [cols, rows], drawn: fixture.drawn, resizes: [...fixture.resizes] };
  });
  const [cols, rows] = hidden.size;
  assert.deepEqual([[hidden.drawn.cols, hidden.drawn.rows], hidden.resizes], [hidden.size, []]);
  await page.evaluate(() => { const { style, dataset } = document.querySelector('.terminal-split-body'); style.display = ''; dataset.reading = 'false'; });
  await page.waitForFunction(([cols, rows]) => {
    const { terminal, resizes } = window.fixture;
    return resizes.length && terminal.cols === cols && terminal.rows === rows && !document.querySelector('[data-fit-pending]') && window.fixture.rows().includes('PS>');
  }, hidden.size);
  const shown = await page.evaluate(() => {
    const { terminal, resizes } = window.fixture, { active } = terminal.buffer;
    return { resizes, cursor: [active.cursorX, active.cursorY], bottom: window.fixture.atBottom(),
      text: Array.from({ length: active.length }, (_, row) => active.getLine(row).translateToString(true)) };
  });
  // Another view may have changed the PTY's size meanwhile, so a pane shown again always names its own.
  assert.deepEqual(shown, { resizes: [hidden.size], cursor: [4, rows - 1], bottom: true, text: ['x'.repeat(cols), ...Array(rows - 2).fill(''), 'PS> '] });
});

test('a pane resized while output is still parsed tells its PTY at once, keeps its rows on screen, and follows behind that output', browserTest, async t => {
  const page = await coveredPane(t, 'dom');
  const before = await page.evaluate(async () => {
    const { fixture } = window, body = document.querySelector('.terminal-split-body');
    body.dataset.reading = 'false';
    fixture.terminal.parser.registerOscHandler(777, () => new Promise(resolve => { fixture.release = () => resolve(true); }));
    fixture.receive({ id: 'terminal', sessionId: 'session', seq: ++fixture.seq, data: '\x1b]777;\x07tail' });
    fixture.sizes = []; fixture.terminal.onResize(({ cols, rows }) => fixture.sizes.push([cols, rows]));
    fixture.resizes.length = 0; body.style.width = '500px';
    return [fixture.terminal.cols, fixture.terminal.rows];
  });
  await page.waitForFunction(() => window.fixture.resizes.length && !document.querySelector('[data-fit-pending]') && window.fixture.rows().includes('started while covered'));
  const waiting = await page.evaluate(() => ({ size: [window.fixture.terminal.cols, window.fixture.terminal.rows], resizes: window.fixture.resizes }));
  assert.deepEqual([waiting.size, waiting.resizes.length, waiting.resizes[0][0] < before[0]], [before, 1, true]);
  // Back at the size the terminal still has: the PTY, which heard another, hears this one too.
  await page.evaluate(() => { document.querySelector('.terminal-split-body').style.width = '1000px'; });
  await page.waitForFunction(() => window.fixture.resizes.length === 2);
  const after = await page.evaluate(async () => {
    const { fixture } = window;
    fixture.release(); await fixture.write(''); await fixture.frames();
    return { sizes: fixture.sizes, resizes: fixture.resizes, shown: fixture.rows().includes('tail') };
  });
  const both = [waiting.resizes[0], before];
  assert.deepEqual(after, { sizes: both, resizes: both, shown: true });
});

test('keys pressed after Ctrl+V reach the shell after the pasted text, while the clipboard is read and while output is still parsed', browserTest, async t => {
  const page = await coveredPane(t, 'dom');
  await page.evaluate(() => {
    const { fixture } = window;
    document.querySelector('.terminal-split-body').dataset.reading = 'false';
    // Never the machine's clipboard: this text, once the test gives it.
    window.agentrix.readClipboard = () => new Promise(resolve => { fixture.read = value => resolve({ ok: true, value }); });
    fixture.terminal.parser.registerOscHandler(777, () => new Promise(resolve => { fixture.release = () => resolve(true); }));
    fixture.terminal.focus();
  });
  const keys = async () => { for (const key of ['a', 'Control+V', 'b', 'Enter']) await page.keyboard.press(key); };
  await keys();
  const reading = await page.evaluate(async () => {
    const { fixture } = window, before = fixture.sent.splice(0);
    fixture.read('echo 1'); await fixture.frames();
    return [before, fixture.sent.splice(0)];
  });
  assert.deepEqual(reading, [['a'], ['echo 1', 'b', '\r']]);
  await page.evaluate(() => { window.fixture.print('\x1b]777;\x07>\x1b[?2004h'); });
  await keys();
  const parsing = await page.evaluate(async () => {
    const { fixture } = window;
    fixture.read('echo 2'); await fixture.frames();
    const before = fixture.sent.splice(0);
    fixture.release(); await fixture.write('');
    return [before, fixture.sent];
  });
  assert.deepEqual(parsing, [['a'], ['\x1b[200~echo 2\x1b[201~', 'b', '\r']]);
});

// A paused terminal keeps the canvas size it last drew; a shorter fit while covered once held its scrollbar above the bottom for good.
for (const renderer of ['dom', 'gpu']) {
  test(`a covered terminal that grows shorter shows its last line at the bottom (${renderer})`, browserTest, async t => {
    const page = await coveredPane(t, renderer);
    const webgl = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
    if (renderer === 'gpu' && !webgl) { t.skip('this browser offers no WebGL'); return; }
    assert.equal(await page.evaluate(() => window.fixture.gpu()), renderer === 'gpu', 'covered it is still fitted, to the cells of the chosen renderer');
    const lines = (label, count) => Array.from({ length: count }, (_, index) => `${label} ${index + 1}\r\n`).join('');
    const state = () => page.evaluate(() => {
      const { rows, buffer: { active } } = window.fixture.terminal;
      return { viewportY: active.viewportY, baseY: active.baseY, length: active.length, rows };
    });
    const shownAtBottom = (last, where) => page.waitForFunction(async last => {
      await window.fixture.frames();
      return !window.fixture.terminal._core._renderService._isPaused && window.fixture.atBottom() && window.fixture.rows().includes(last);
    }, last, { timeout: 5000 * timeoutScale }).catch(async error => assert.fail(`${where}: ${JSON.stringify(await state())} ${error.message}`));
    await page.evaluate(text => window.fixture.write(text), lines('covered', 80));

    // Covered, the split grows shorter while output keeps coming, then the native view steps aside.
    const before = await page.evaluate(() => window.fixture.terminal.rows);
    await page.evaluate(() => { document.querySelector('.terminal-split-body').style.height = '300px'; });
    await page.waitForFunction(rows => window.fixture.terminal.rows < rows && !document.querySelector('[data-fit-pending]'), before);
    await page.evaluate(async text => { await window.fixture.frames(); await window.fixture.write(text); await window.fixture.frames(); }, lines('shorter', 60));
    assert.ok(await page.evaluate(() => window.fixture.atBottom()), `covered: ${JSON.stringify(await state())}`);
    await page.evaluate(() => { document.querySelector('.terminal-split-body').dataset.reading = 'false'; });
    await shownAtBottom('shorter 60', 'split');
    await page.evaluate(text => window.fixture.write(text), lines('after', 5));
    await shownAtBottom('after 5', 'later output');
  });
}
