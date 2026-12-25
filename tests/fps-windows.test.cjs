// What the dashboard, the Virtual Lab, the settings, team memory and the dictation window draw: nothing before their first picture is there, then only what
// changed. Drawing is counted in elements made (jsx calls) by real React over a page of a few lines, or by the hook harness.
require('./fixtures/lab-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const jsxRuntime = require('react/jsx-runtime');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createDashboardWindow } = require('../electron/features/dashboard/window.cjs');
const { createLabWindow } = require('../electron/features/lab/window.cjs');
const { createDashboard } = require('../electron/features/dashboard/index.cjs');
const { createLab } = require('../electron/features/lab/index.cjs');

const noop = () => {};
const turns = async () => { for (let turn = 0; turn < 30; turn++) await null; };

// ---- the windows ----
class FakeWindow extends EventEmitter {
  constructor() {
    super(); Object.assign(this, { shows: 0, visible: false, opacity: [], asked: [] });
    this.webContents = Object.assign(new EventEmitter(), { mainFrame: { url: '' }, messages: [], setZoomMode: noop, setZoomFactor: noop, getZoomFactor: () => 1,
      setWindowOpenHandler: noop, send: (...args) => this.webContents.messages.push(args),
      capturePage: () => new Promise((resolve, reject) => { this.asked.push({ resolve, reject }); }) });
  }
  isDestroyed() { return !!this.destroyed; }
  isMinimized() { return !!this.minimized; }
  isVisible() { return this.visible; }
  painted() { for (const { resolve } of this.asked.splice(0)) resolve({ isEmpty: () => false }); }
  empty() { for (const { resolve } of this.asked.splice(0)) resolve({ isEmpty: () => true }); }
  lost(error) { for (const { reject } of this.asked.splice(0)) reject(error); }
  setOpacity(value) { this.opacity.push(value); }
  show() { this.shows++; this.visible = true; this.emit('show'); }
  hide() { this.visible = false; this.emit('hide'); }
  close() { this.destroyed = true; this.emit('closed'); }
  getContentSize() { return [1180, 820]; }
  getMinimumSize() { return [820, 600]; }
  async loadURL() { this.webContents.emit('did-finish-load'); }
}
for (const name of ['focus', 'restore', 'setBackgroundColor', 'setContentSize', 'setMinimumSize']) FakeWindow.prototype[name] = noop;

function opened(create, extra = {}) {
  const made = [], settings = { theme: 'light', language: 'zh', uiZoom: 100 };
  const given = { BrowserWindow: class extends FakeWindow { constructor() { super(); made.push(this); } }, getSettings: () => settings, getMainWindow: () => null,
    t: text => text, platform: 'win32', ...extra };
  return { made, window: create(given) };
}

async function waitsForItsPage(t, create) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { made, window } = opened(create), opening = window.open();
  await turns();
  assert.equal(made[0].shows, 0, 'Windows would fill it with its own dark');
  for (const fail of ['lost', 'empty']) {
    made[0][fail](new Error('UnknownVizError')); await turns(); t.mock.timers.tick(8); await turns();
    assert.equal(made[0].shows, 0, 'no picture yet: it is asked for again');
  }
  made[0].painted(); await opening;
  assert.equal(made[0].shows, 1, 'and it opens also when ready-to-show never comes');
  assert.deepEqual(made[0].opacity, [0], 'see-through until its first frame is on the screen');
  made[0].lost(new Error('UnknownVizError')); await turns(); assert.deepEqual(made[0].opacity, [0]);
  t.mock.timers.tick(8); await turns(); made[0].painted(); await turns(); assert.deepEqual(made[0].opacity, [0, 1]);
  await window.open(); assert.deepEqual([made[0].shows, made[0].opacity.length], [2, 2], 'raising it again hides nothing');
  const early = opened(create), second = early.window.open();
  await turns(); early.made[0].emit('ready-to-show'); early.made[0].painted(); await second;
  assert.equal(early.made[0].shows, 1, 'shown once, by whichever comes first');
  const gone = opened(create), third = gone.window.open();
  await turns(); gone.made[0].close(); gone.made[0].lost(new Error('gone')); await turns(); t.mock.timers.tick(8); await third;
  assert.equal(gone.made[0].shows, 0);
  const never = opened(create), fourth = never.window.open();
  await turns(); t.mock.timers.tick(1000); await turns(); t.mock.timers.tick(8); await fourth; t.mock.timers.tick(1000); await turns();
  t.mock.timers.tick(8); await turns();
  assert.deepEqual([never.made[0].shows, never.made[0].opacity], [1, [0, 1]], 'without any picture it still opens, and is never left see-through');
}
test('the dashboard whose load ends before its first paint is not shown until a frame of its page is there', t => waitsForItsPage(t, createDashboardWindow));
test('the lab whose load ends before its first paint is not shown until a frame of its page is there', t => waitsForItsPage(t, createLabWindow));

test('on macOS and Linux the dashboard and lab show without hiding opacity or waiting on capturePage', async () => {
  for (const platform of ['darwin', 'linux']) {
    for (const create of [createDashboardWindow, createLabWindow]) {
      const { made, window } = opened(create, { platform });
      await window.open();
      assert.deepEqual([made[0].shows, made[0].opacity, made[0].asked.length], [1, [], 0], `${platform}: load path`);
      made[0].close();
      const early = [], gate = Promise.withResolvers();
      const { window: earlyWin } = opened(create, { platform, BrowserWindow: class extends FakeWindow {
        constructor() { super(); early.push(this); }
        loadURL() { return gate.promise; }
      } });
      const opening = earlyWin.open();
      early[0].emit('ready-to-show');
      assert.deepEqual([early[0].shows, early[0].opacity, early[0].asked.length], [1, [], 0], `${platform}: ready-to-show path`);
      gate.resolve(); await opening;
      early[0].close();
    }
  }
});

const ipcMain = Object.assign(new EventEmitter(), { handle: noop, removeHandler: noop });
const seenBy = async (t, create, notify, channel, wait) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { made, window } = opened(create, { ipcMain, userData: 'unused', getProjects: () => [] });
  t.after(() => window.dispose());
  const opening = window.open(); await turns(); made[0].painted(); await opening;
  const sent = () => made[0].webContents.messages.filter(([name]) => name === channel).length;
  const news = async times => { for (let at = 0; at < times; at++) { notify(); t.mock.timers.tick(wait); await turns(); } };
  await news(1); assert.equal(sent(), 1, 'a window in view is told');
  made[0].hide(); await news(20); assert.equal(sent(), 1, 'a hidden one is not');
  made[0].show(); t.mock.timers.tick(wait); await turns(); assert.equal(sent(), 2, 'it is told once as it comes back');
  made[0].minimized = true; made[0].emit('minimize'); made[0].minimized = false; made[0].emit('restore'); t.mock.timers.tick(wait); await turns();
  assert.equal(sent(), 2, 'and not without news');
};
test('a hidden dashboard is sent nothing, and the newest state once it is seen again', t => {
  let tell;
  return seenBy(t, options => createDashboard({ ...options, records: { subscribe: run => { tell = run; return noop; } } }), () => tell('runs'), 'dashboard:changed', 1000);
});
test('a hidden Virtual Lab is sent nothing, and the newest state once it is seen again', t => {
  let tell;
  const engine = { ready: Promise.resolve(), subscribe: run => { tell = run; return noop; }, list: async () => [], close: noop };
  for (const action of ['projects', 'sources', 'aaKey', 'sample', 'estimate', 'start', 'stop', 'remove']) engine[action] = noop;
  return seenBy(t, options => createLab({ ...options, engine }), () => tell(), 'lab:changed', 250);
});

// ---- a page of a few lines for react-dom ----
class Node {
  constructor(tag, ownerDocument, nodeType = 1) {
    Object.assign(this, { tagName: tag, nodeName: tag, nodeType, ownerDocument, childNodes: [], parentNode: null,
      namespaceURI: 'http://www.w3.org/1999/xhtml' });
    this.style = { removeProperty: noop, setProperty: (name, value) => { this.style[name] = value; } };
  }
  insertBefore(node, before) {
    node.parentNode?.removeChild(node); node.parentNode = this;
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); node.parentNode = null; return node; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  set textContent(text) { this.childNodes = text ? [Object.assign(new Node('#text', this.ownerDocument, 3), { nodeValue: text })] : []; }
  get text() { return this.nodeValue ?? this.childNodes.map(node => node.text).join(''); }
  setAttribute(name, value) { this[name === 'class' ? 'className' : name] = value; }
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { page.reads++; return { left: 0, width: 640 }; }
  find(name) { return (this.className ?? '').split(' ').includes(name) ? this : this.childNodes.reduce((found, node) => found ?? node.find(name), null); }
  get props() { return this[Object.keys(this).find(key => key.startsWith('__reactProps'))]; }
}
for (const name of ['removeAttribute', 'addEventListener', 'removeEventListener']) Node.prototype[name] = noop;
let page;

// The renderer's own files as the page loads them; styles are nothing and `given` stands in for packages.
function sources(given) {
  const loaded = new Map();
  const load = file => {
    if (loaded.has(file)) return loaded.get(file).exports;
    const mod = new Module(file, module), original = mod.require.bind(mod);
    Object.assign(mod, { filename: file, paths: Module._nodeModulePaths(path.dirname(file)) }); loaded.set(file, mod);
    mod.require = name => {
      if (given[name] || name.endsWith('.css')) return given[name] ?? {};
      const found = name.startsWith('.') && ['', '.ts', '.tsx'].map(end => path.resolve(path.dirname(file), name + end)).find(at => /\.tsx?$/.test(at) && fs.existsSync(at));
      return found ? load(found) : original(name);
    };
    const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
    mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { fileName: file, compilerOptions }).outputText, file);
    return mod.exports;
  };
  return file => load(path.resolve(__dirname, '..', file));
}

// The page of `file` drawn by React: made() gives the elements made since it was asked last, by component or tag name.
function mount(t, file) {
  const visibility = new Set(), document = new Node('#document', null, 9);
  page = { reads: 0, unseen: false };
  Object.assign(document, { documentElement: { dataset: {}, hasAttribute: () => page.unseen }, visibilityState: 'visible', activeElement: null,
    createTextNode: text => Object.assign(new Node('#text', document, 3), { nodeValue: text }),
    createElement: tag => new Node(tag, document), createElementNS: (_space, tag) => new Node(tag, document),
    addEventListener: (type, run) => type === 'visibilitychange' && visibility.add(run), removeEventListener: (_type, run) => visibility.delete(run) });
  const window = { document, HTMLIFrameElement: class {}, addEventListener: noop, removeEventListener: noop, getSelection: () => null };
  document.defaultView = window;
  stubGlobals(t, { document, window, innerWidth: 1180, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} } });
  let counts = {};
  const counted = make => (type, ...rest) => { const name = type?.type?.name ?? type?.name ?? type; counts[name] = (counts[name] ?? 0) + 1; return make(type, ...rest); };
  const load = sources({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
    'react/jsx-runtime': { ...jsxRuntime, jsx: counted(jsxRuntime.jsx), jsxs: counted(jsxRuntime.jsxs) } });
  const root = require('react-dom/client').createRoot(document.appendChild(new Node('div', document)));
  stubGlobals(t, {}, () => React.act(() => root.unmount()));
  const made = () => { const now = counts; counts = {}; return Object.assign(now, { total: Object.values(now).reduce((sum, count) => sum + count, 0) }); };
  return { document, made, exported: load(file), draw: element => React.act(async () => { root.render(element); await turns(); }),
    see: seen => React.act(() => { page.unseen = !seen; visibility.forEach(run => run()); }) };
}
const ok = value => ({ ok: true, value: structuredClone(value) });
const actions = { minimize: noop, maximize: noop, close: noop };

test('the dashboard draws only the charts with new numbers, and the pointer over the trend only the cross line and the tip', async t => {
  const model = 'claude-opus-5-5', row = { model, agent: 'claude', tasks: 90, passed: 60, failed: 30, untested: 0, unfinished: 0, passRate: 2 / 3, small: false };
  const buckets = Array.from({ length: 30 }, (_, at) => `2026-11-${String(at + 1).padStart(2, '0')}`);
  const summary = { generatedAt: 1, query: {}, projects: [], minTasks: 5, models: [row], kinds: [{ ...row, kind: 'core' }],
    trend: { unit: 'day', buckets, points: buckets.map(bucket => ({ bucket, model, tasks: 3, passed: 2, passRate: 2 / 3 })) } };
  let changed;
  const bridge = { ...actions, summary: async () => ok(summary), appearance: async () => ok({ theme: 'light', language: 'zh', uiZoom: 100 }), onAppearance: () => noop,
    onChanged: run => { changed = run; return noop; } };
  const view = mount(t, 'src/features/dashboard/Dashboard.tsx');
  await view.draw(React.createElement(view.exported.Dashboard, { bridge }));
  const all = view.made(), refresh = async () => { summary.generatedAt++; await React.act(async () => { changed(); await turns(); }); return view.made(); };
  assert.ok(all.svg && all.table && all.td > 30);
  const idle = await refresh();
  assert.deepEqual([idle.svg, idle.td, idle.Panel, idle.li], [undefined, undefined, undefined, undefined], 'the same numbers draw no chart');
  summary.kinds[0].tasks = 91;
  const one = await refresh();
  assert.deepEqual([one.Cell, one.Trend, one.TrendTable, one.polyline], [1, undefined, undefined, undefined], 'a new number in one chart draws that one');

  const hit = view.document.find('hit'), move = x => React.act(() => hit.props.onPointerMove({ clientX: x, clientY: 90 }));
  page.reads = 0;
  move(60); move(61); view.made(); move(62); move(63);
  assert.equal(view.made().total, 0, 'inside one day nothing is drawn again');
  assert.equal(view.document.find('tip').style.transform, 'translate(75px, 106px)', 'and the tip still follows');
  move(200); const next = view.made();
  assert.ok(next.total <= 6, JSON.stringify(next)); assert.equal(next.polyline, undefined); assert.equal(next.td, undefined);
  move(1100); assert.equal(view.document.find('tip').style.transform, 'translate(calc(1088px - 100%), 106px)', 'near the right edge it sits on the other side');
  assert.equal(page.reads, 1, 'where the chart starts is read once');
  await React.act(() => view.document.find('chart').props.onPointerLeave()); assert.equal(view.document.find('tip'), null);
});

function experiment(id, state = 'running', count = 30) {
  const tasks = Array.from({ length: count }, (_, at) => ({ id: `t${at}`, source: 'history', title: `task ${at}`, kind: 'core' }));
  const run = (task, arm) => ({ id: `${task.id}-${arm}`, taskId: task.id, source: 'history', arm, repeat: 1, state: 'queued', startedAt: null, endedAt: null, activeModel: null,
    testsPassed: null, testsTotal: null, score: null, reviewIssues: null, costUsd: null, outputTokens: null, rework: null });
  return { id, name: id, createdAt: 1, projectId: 'p', projectName: 'p', sources: ['history'],
    lanes: [{ source: 'history', state, scope: 'p', metric: 'hidden-tests', budgetUsd: 9, spentUsd: 0, error: null }],
    tasks, arms: ['opus', 'sol'], repeats: 1, budgetUsd: 9, spentUsd: 0, state, runs: tasks.flatMap(task => [run(task, 'opus'), run(task, 'sol')]) };
}
async function lab(t, experiments) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1e6 });
  let push;
  const bridge = { ...actions, list: async () => ok(experiments), projects: async () => ok([]), sources: async () => ok([]),
    appearance: async () => ok({ theme: 'light', language: 'zh', uiZoom: 100 }),
    onAppearance: () => noop, onChange: run => { push = run; return noop; } };
  const view = mount(t, 'src/features/lab/Lab.tsx');
  await view.draw(React.createElement(view.exported.Lab, { bridge }));
  return Object.assign(view, { send: async () => { view.made(); await React.act(async () => { push(structuredClone(experiments)); await turns(); }); return view.made(); } });
}

test('a push to the Virtual Lab draws only the experiment that changed, and one that changed nothing draws nothing', async t => {
  const experiments = Array.from({ length: 12 }, (_, at) => experiment(`e${at}`, at ? 'done' : 'running', 4)), view = await lab(t, experiments);
  assert.equal(view.made().MiniChart, 12);
  assert.equal((await view.send()).total, 0);
  experiments[0].runs[0].state = 'running';
  assert.equal((await view.send()).MiniChart, 1);
});

test('a run that moves on draws its own tile, the clock draws one line a second, and a hidden window none', async t => {
  const running = experiment('e0'), view = await lab(t, [running]);
  running.runs[0].startedAt = 1e6 - 5000; await view.send();
  await React.act(() => view.document.find('card-open').props.onClick());
  assert.ok(view.made().Tile >= 60);
  Object.assign(running.runs[0], { state: 'running', activeModel: 'opus' }); const icons = view.document.find('tile-row');
  await view.send(); assert.match(icons.firstChild.className, /running/);
  const tick = seconds => { view.made(); for (let at = 0; at < seconds; at++) React.act(() => t.mock.timers.tick(1000)); return view.made(); };
  const before = view.document.find('overall-text').childNodes[1].text;
  assert.deepEqual(tick(10), { p: 10, total: 10 }); assert.notEqual(view.document.find('overall-text').childNodes[1].text, before);
  view.see(false); assert.equal(tick(10).total, 0);
  view.see(true); assert.equal(tick(1).p, 1);
});

test('a hidden or minimized Virtual Lab tells its page, which then pauses what moves', async () => {
  const { made, window } = opened(createLabWindow), opening = window.open();
  await turns(); made[0].painted(); await opening;
  const said = () => made[0].webContents.messages.splice(0).filter(([name]) => name === 'lab:seen').map(([, seen]) => seen);
  assert.deepEqual(said(), [true]);
  for (const event of ['minimize', 'restore', 'hide', 'show']) made[0].emit(event);
  assert.deepEqual(said(), [false, true, false, true]);
  const css = readCss('src/features/lab/lab.css');
  for (const part of ['*', '*::before', '*::after']) assertRule(css, `:root[data-unseen] .lab ${part}`, { 'animation-play-state': 'paused' });
});

test('team memory read again draws no card whose entry is the same', async t => {
  const entry = at => ({ id: `d${at}`, key: `k${at}`, version: 1, kind: 'decision', title: `entry ${at}`, state: 'draft', layer: 'project',
    statement: 's', reason: 'r', paths: [], anchors: [], flags: [], events: [], created_at: 1, author: null, task: null });
  const entries = Array.from({ length: 50 }, (_, at) => entry(at));
  const api = { entries: async () => structuredClone({ available: true, entries }), rules: async () => ({ available: true, rules: [] }) };
  const view = mount(t, 'src/features/team-memory/TeamMemoryTab.tsx');
  window.agentrix = { teamMemory: api };
  await view.draw(React.createElement(view.exported.TeamMemoryTab, { projectId: 'fps', shown: true, conductor: true, seatName: noop,
    onCount: noop }));
  assert.equal(view.made().MemoryEntryCard, 50);
  const again = async () => { await React.act(async () => { view.document.find('tm-nav').lastChild.props.onClick(); await turns(); }); return view.made().MemoryEntryCard; };
  assert.equal(await again(), undefined);
  entries[3].title = 'new words'; assert.equal(await again(), 1);
  await React.act(() => view.document.find('tm-fold').props.onClick()); assert.equal(view.made().MemoryEntryCard, 1, 'a fold draws its own card');
});

// ---- dictation ----
test('the voice meter rests while the level holds, and wakes as it moves', t => {
  const frames = [], hear = new Set(), stage = { style: {
    value: null, getPropertyValue() { return this.value; }, setProperty(_name, value) { this.value = value; }, removeProperty() { this.value = null; },
  } };
  let level = 0, clock = 0;
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop, document: { querySelector: () => null }, CSS: { escape: text => text } });
  const view = hookHarness('src/features/voice/VoiceButton.tsx', { '@phosphor-icons/react': {}, './i18n': { t: text => text }, './shortcuts': {}, './observeBounds': { observeBounds: () => noop },
    './motion': { motionReduced: () => false, observeMotion: () => noop }, './voice-level': rendererLoader()('src/features/voice/voice-level.ts'),
    './voice-input': { useVoice: () => ({ recording: 't1', busy: null }), getVoiceLevel: () => level, onVoiceLevel: run => { hear.add(run); return () => hear.delete(run); } },
  }, { useRef: () => ({ current: stage }) });
  view.render('VoiceOverlay');
  const run = limit => { let count = 0; while (frames.length && count < limit) { count++; clock += 4; frames.shift()(clock); } return count; };
  assert.ok(run(240) <= 2, 'silence takes no frames');
  level = .5; hear.forEach(tell => tell()); const rising = run(2000);
  assert.ok(rising > 10 && rising < 500, String(rising)); assert.equal(stage.style.value, '0.5000');
  hear.forEach(tell => tell()); assert.equal(frames.length, 0, 'the same level again wakes nothing');
  view.dispose(); assert.equal(hear.size, 0);
});

test('one terminal’s dictation leaves every other microphone button as it is', () => {
  let voice = { microphone: true, model: { ready: true }, recording: null, opening: false, busy: null, label: null, draft: '', corrected: null };
  const read = {}, { VoiceButton } = rendererLoader({ '@phosphor-icons/react': {}, './i18n': { t: text => text },
    './shortcuts': { shortcut: () => '' }, './motion': {}, './observeBounds': {}, './voice-level': {},
    './voice-input': { useVoice: (select = state => state) => { read.value = select(voice); return read.value; } } })('src/features/voice/VoiceButton.tsx');
  const seen = id => { VoiceButton({ terminalId: id, sessionId: null, name: '', onError: noop }); return read.value; };
  const other = seen('t2');
  for (const patch of [{ recording: 't1', opening: true }, { opening: false }, { draft: 'one' }, { draft: 'one two' }, { recording: null, busy: 't1' }]) {
    voice = { ...voice, ...patch }; assert.equal(seen('t2'), other); assert.equal(seen('t1'), voice);
  }
  voice = { ...voice, microphone: false }; assert.notEqual(seen('t2'), other); assert.equal(seen('t2').microphone, false);
});

test('a settings page is not drawn again when the window around it is', t => {
  const pages = { './AboutSettings': { AboutSettings: 'about' }, './AgentRuntimeSettings': { AgentRuntimeSettings: 'runtime' }, './ShortcutSettings': { ShortcutSettings: 'shortcuts' } };
  const find = (node, type) => Array.isArray(node) ? node.map(child => find(child, type)).find(Boolean) : node?.type === type ? node : node?.props && find(node.props.children, type);
  const settings = { language: 'zh' }, calls = [];
  stubGlobals(t, { navigator: { userAgent: '' } });
  for (const section of ['about', 'runtime', 'shortcuts']) {
    const view = hookHarness('src/features/settings/SettingsDialog.tsx', {
      '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: text => text },
      './VoiceSettings': {}, './AgentsSettings': {}, './platform': { commandShortcut: noop }, './TerminalFontSettings': {}, './UserAvatarSetting': {}, './ThemeSetting': {},
      './Select': {}, './ProjectImagesSettings': {}, './cli-names': { cliNames: noop }, ...pages });
    t.after(() => view.dispose());
    const draw = id => find(view.render('SettingsDialog', { settings, updates: null, agents: null, initialSection: section, update: () => {},
      onAgents: noop, onCheckUpdate: () => calls.push(id) }).result, section);
    const first = draw(1); assert.ok(first, section);
    assert.equal(draw(2), first, `${section}: the same element, which React leaves alone`);
    if (section === 'about') { first.props.onCheck(); assert.deepEqual(calls, [2], 'its buttons still reach the newest action'); }
  }
});
