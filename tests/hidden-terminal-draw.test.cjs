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

test('a terminal covered by its reading view takes its drawn screen out of layout and keeps its host measurable', () => {
  const css = readCss('src/features/reading/reading.css');
  // xterm pauses its renderer only when an IntersectionObserver finds .xterm-screen out of view; visibility is ignored.
  assert.equal(css.rule(`${covered} .xterm-screen`)?.display, 'none');
  for (const { selectors, property, value } of css.declarations) {
    for (const selector of selectors) {
      if (selector.includes('.xterm-screen')) assert.ok(selector.startsWith(`${covered} `), `${selector} reaches only the covered host, not the popup`);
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
    dispose() {}
  }
  const harness = hookHarness('src/features/terminal/TerminalPane.tsx', {
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (props.className === 'terminal-host') props.ref.current = host; return jsx.jsx(type, props); } },
    '@xterm/xterm': { Terminal }, '@xterm/xterm/css/xterm.css': {},
    './terminal-popup': { registerReadingTerminal: () => noop },
    './terminal-fit': { fitTerminal: terminal => fits.push(terminal) },
    './terminal-links': { createTerminalLinkProvider: noop }, './terminal-styling': { styleTerminal: () => disposable },
    './terminal-theme': { terminalOptions: { fontWeight: 400 }, terminalTheme: noop },
    './terminal-renderer': { gpuRenderer: () => ({ set: noop, dispose: noop }), setTerminalWeight: noop, terminalRenderer: () => 'dom', useTerminalRenderer: () => 'dom' },
    './terminal-font': { terminalFontFamily: () => 'monospace' }, './terminal-screen': { registerScreen: () => noop, setQueueCount: noop, setScreenAgent: noop, writeScreen: noop },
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
  for (const file of ['TerminalPane.tsx', 'terminal-fit.ts', 'terminal-popup.ts', 'terminal-renderer.ts', 'terminal-selection.ts']) {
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
  await page.setContent('<div class="terminal-split-body" data-reading="true" style="position:relative;width:1000px;height:600px"></div><div id="popup" style="width:700px;height:400px"></div>');
  await page.addStyleTag({ path: path.join(root, 'node_modules/@xterm/xterm/css/xterm.css') });
  await page.addStyleTag({ path: path.join(root, 'src/features/reading/reading.css') });
  await page.addStyleTag({ content: '.terminal-host,.xterm { width:100%; height:100%; overflow:hidden; }' });
  await page.addScriptTag({ path: path.join(root, 'node_modules/@xterm/xterm/lib/xterm.js') });
  await page.addScriptTag({ path: path.join(root, 'node_modules/@xterm/addon-webgl/lib/addon-webgl.js') });
  await page.evaluate(({ sources, renderer }) => {
    const noop = () => {}, disposable = { dispose: noop }, modules = new Map();
    const fixture = window.fixture = { draws: [] };
    // The paused resize waits for the reveal instead of an idle slot, as on a busy renderer.
    window.requestIdleCallback = () => 1; window.cancelIdleCallback = noop;
    const stubs = {
      '@xterm/xterm': { Terminal: window.Terminal }, '@xterm/addon-webgl': { WebglAddon: window.WebglAddon.WebglAddon },
      'terminal-screen': { setQueueCount: noop, setScreenAgent: noop, registerScreen: (_id, terminal) => {
        fixture.terminal = terminal;
        const service = terminal._core._renderService, render = service._renderRows.bind(service);
        service._renderRows = (start, end) => { fixture.draws.push({ start, end }); render(start, end); };
        return noop;
      }, writeScreen: (_id, data) => fixture.terminal.write(data) },
      'terminal-links': { createTerminalLinkProvider: noop }, 'terminal-styling': { styleTerminal: () => disposable },
      'terminal-theme': { terminalOptions: { fontWeight: 400 }, terminalTheme: () => ({}) }, 'terminal-contrast': { keepTerminalContrast: noop },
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
    window.agentrix = {
      onTerminalData: () => noop, onTerminalPaste: () => noop, terminalFocus: noop, writeTerminal: noop, resizeTerminal: noop,
      attachTerminal: async () => ({ ok: true, value: { sessionId: 'session', seq: 0, data: 'started under the reading view\r\n' } }),
    };
    load('terminal-renderer').setTerminalRenderer(renderer);
    fixture.popup = load('terminal-popup');
    fixture.rows = () => [...document.querySelectorAll('.xterm-rows > div')].map(row => row.textContent).join('\n');
    fixture.write = text => new Promise(resolve => fixture.terminal.write(text, resolve));
    fixture.frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    fixture.gpu = () => !fixture.terminal._core._renderService._renderer.value._rowFactory;
    fixture.atBottom = () => fixture.terminal.buffer.active.viewportY === fixture.terminal.buffer.active.baseY;
    const React = load('react'), { flushSync } = load('react-dom');
    const app = load('react-dom/client').createRoot(document.querySelector('.terminal-split-body'));
    flushSync(() => app.render(React.createElement(load('TerminalPane').TerminalPane, {
      id: 'terminal', sessionId: 'session', fontSize: 12, focused: false, onError: message => { throw new Error(message); }, onOpenLink: noop,
    })));
  }, { sources, renderer });

  // Started under the reading view: the renderer pauses, and the pane still fits the host's room.
  await page.waitForFunction(() => {
    const terminal = window.fixture.terminal, cell = terminal?._core._renderService.dimensions.css.cell;
    return cell?.width > 0 && terminal._core._renderService._isPaused && !document.querySelector('[data-fit-pending]')
      && terminal.cols === Math.floor((1000 - 14) / cell.width) && terminal.rows === Math.floor(600 / cell.height);
  });
  return page;
}

test('a covered terminal fits and draws nothing, its popup draws, and uncovering repaints every row', browserTest, async t => {
  const page = await coveredPane(t, 'dom');
  const coveredDraws = async text => page.evaluate(async text => {
    await window.fixture.frames();
    const before = window.fixture.draws.length;
    await window.fixture.write(text); await window.fixture.frames();
    return { draws: window.fixture.draws.length - before, shown: window.fixture.rows().includes(text.trim()) };
  }, text);
  assert.deepEqual(await coveredDraws('output while covered\r\n'), { draws: 0, shown: false }, 'covered output is not drawn');

  // The reading view's terminal popup moves xterm out of the covered host and draws it, then gives it back.
  await page.evaluate(() => { window.fixture.restore = window.fixture.popup.mountReadingTerminal('terminal', 'session', document.getElementById('popup'), false); });
  await page.waitForFunction(() => !window.fixture.terminal._core._renderService._isPaused && window.fixture.rows().includes('output while covered'));
  await page.evaluate(() => window.fixture.restore());
  await page.waitForFunction(() => window.fixture.terminal._core._renderService._isPaused);
  assert.deepEqual(await coveredDraws('more while covered again\r\n'), { draws: 0, shown: false }, 'covered again, drawing pauses again');

  // Back to the terminal: one repaint of every row brings what came while covered.
  const rows = await page.evaluate(() => { window.fixture.draws.length = 0; document.querySelector('.terminal-split-body').dataset.reading = 'false'; return window.fixture.terminal.rows; });
  await page.waitForFunction(() => !window.fixture.terminal._core._renderService._isPaused && window.fixture.rows().includes('more while covered again'));
  const draws = await page.evaluate(() => window.fixture.draws);
  assert.ok(draws.some(({ start, end }) => start === 0 && end === rows - 1), JSON.stringify({ rows, draws }));
  assert.ok(await page.evaluate(() => window.fixture.rows().includes('started under the reading view')), 'the earliest output is repainted too');
});

// A paused terminal keeps the canvas size it last drew; a shorter fit while covered once held its scrollbar above the bottom for good.
for (const renderer of ['dom', 'gpu']) {
  test(`a covered terminal that grows shorter, in its popup or its own split, shows its last line at the bottom (${renderer})`, browserTest, async t => {
    const page = await coveredPane(t, renderer);
    const gpu = await page.evaluate(() => window.fixture.gpu());
    if (renderer === 'gpu' && !gpu) { t.skip('this browser offers no WebGL'); return; }
    assert.equal(gpu, renderer === 'gpu', 'the chosen renderer draws');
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

    // The popup is shorter than the split: the terminal fits it as it moves in.
    await page.evaluate(() => { window.fixture.restore = window.fixture.popup.mountReadingTerminal('terminal', 'session', document.getElementById('popup'), false); });
    await shownAtBottom('covered 80', 'popup');
    await page.evaluate(() => window.fixture.restore());
    await page.waitForFunction(() => window.fixture.terminal._core._renderService._isPaused);

    // Covered again, the split grows shorter while output keeps coming, then the reading view steps aside.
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
