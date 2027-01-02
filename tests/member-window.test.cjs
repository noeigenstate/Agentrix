const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ENDED_ONLY } = require('../electron/app/room-send.cjs');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { progressOf } = require('../electron/features/run-steps/run-steps.mjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { createStepTracker } = require('../electron/features/agents/dispatch-memory.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { appendRunSteps, createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { replyFiles } = require('../src/features/reading/reply-files.ts');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

// The member window, rendered without Electron or a DOM: a small renderer walks the element tree, keeps each component's hooks by its place in
// the tree, runs effects when their dependencies change and draws again until nothing changes. Hosts are plain objects; an element with a ref
// gets a stand-in node that keeps its scroll position between draws and, like a dialog, opens and closes. The bridge is a stand-in that records
// every read.
const REACT_LAZY = Symbol.for('react.lazy');
function renderer() {
  const instances = new Map(), nodes = new Map(), pending = [];
  let current = null, cursor = 0, dirty = false, effects = [], seen = new Set(), root = null, tree = null;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const slot = init => { const at = cursor++; if (!(at in current.slots)) current.slots[at] = init(); return current.slots[at]; };
  const hooks = {
    ...React,
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [state.value, value => { const next = typeof value === 'function' ? value(state.value) : value; if (!Object.is(next, state.value)) { state.value = next; dirty = true; } }];
    },
    useRef: initial => slot(() => ({ current: initial })),
    useMemo(make, deps) { const memo = slot(() => ({})); if (!same(deps, memo.deps)) Object.assign(memo, { value: make(), deps }); return memo.value; },
    useCallback: (callback, deps) => hooks.useMemo(() => callback, deps),
    useSyncExternalStore(subscribe, snapshot) {
      const store = slot(() => ({}));
      if (store.subscribe !== subscribe) { store.off?.(); store.subscribe = subscribe; store.off = subscribe(() => { dirty = true; }); }
      return snapshot();
    },
    useEffect(run, deps) {
      const effect = slot(() => ({ effect: true }));
      if (!deps || !same(deps, effect.deps)) effects.push(() => { effect.cleanup?.(); effect.deps = deps; effect.cleanup = run(); });
    },
    lazy(factory) {
      let component = null;
      pending.push(factory().then(module => { component = module.default; dirty = true; }));
      return function Lazy(props) { return component ? React.createElement(component, props) : null; };
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const release = instance => { for (const item of instance.slots) { item?.cleanup?.(); item?.off?.(); } };
  const expand = (node, where) => {
    if (node == null || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((child, index) => expand(child, `${where}/${child?.key ?? index}`));
    const { type, props } = node;
    if (type?.$$typeof === REACT_LAZY) throw new Error('React.lazy is replaced in these tests');
    if (typeof type === 'function') {
      const key = `${where}:${type.name}${node.key == null ? '' : `#${node.key}`}`;
      seen.add(key);
      if (!instances.has(key)) instances.set(key, { slots: [] });
      const outer = [current, cursor];
      current = instances.get(key); cursor = 0;
      const output = type(props);
      [current, cursor] = outer;
      return expand(output, key);
    }
    if (typeof type !== 'string') return expand(props.children, where);
    const key = `${where}/${type}`, host = { type, props, children: [expand(props.children, key)].flat(Infinity).filter(child => child != null) };
    if (props.ref) {
      if (!nodes.has(key)) {
        nodes.set(key, { closest: () => null, scrollTop: 0, scrollHeight: 1000, clientHeight: 300, querySelector: () => null, querySelectorAll: () => [],
          open: false, showModal() { this.open = true; }, close() { this.open = false; } });
      }
      props.ref.current = nodes.get(key);
    }
    return host;
  };
  const draw = () => {
    for (let round = 0; ; round++) {
      if (round > 30) throw new Error('the window did not settle');
      seen = new Set(); effects = []; dirty = false;
      tree = expand(root(), 'root');
      for (const [key, instance] of instances) if (!seen.has(key)) { release(instance); instances.delete(key); }
      for (const run of effects) run();
      if (!dirty) return tree;
    }
  };
  const all = (node = tree) => Array.isArray(node) ? node.flat(Infinity).flatMap(child => all(child))
    : !node || typeof node === 'string' ? [] : [node, ...node.children.flatMap(child => all(child))];
  const text = node => Array.isArray(node) ? node.flat(Infinity).map(text).join('') : typeof node === 'string' ? node : node ? node.children.map(text).join('') : '';
  return {
    hooks,
    mount(make) { root = make; return draw(); },
    draw,
    // The bridge answers with already-settled promises, so the window's reads finish within a few microtask turns; no timer is needed.
    async settle() {
      for (let round = 0; round < 10; round++) {
        await Promise.all(pending.splice(0));
        for (let turn = 0; turn < 20; turn++) await Promise.resolve();
        if (dirty) draw();
      }
      return tree;
    },
    all, text,
    find: test => all().find(test),
    byClass: name => all().filter(node => String(node.props.className ?? '').split(' ').includes(name)),
    dispose() { for (const instance of instances.values()) release(instance); instances.clear(); },
  };
}

function loader(hooks, overrides) {
  const compiled = new Map();
  const resolveFrom = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate))
    .find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  const load = filename => {
    if (compiled.has(filename)) return compiled.get(filename).exports;
    const mod = new Module(filename, module);
    mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
    compiled.set(filename, mod);
    const original = mod.require.bind(mod);
    mod.require = name => {
      if (name === 'react') return hooks;
      if (Object.hasOwn(overrides, name)) return overrides[name];
      if (name.endsWith('.css')) return {};
      if (name === '@phosphor-icons/react') return new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
      return name.startsWith('.') && !name.endsWith('.json') && !name.endsWith('.mjs') && !name.endsWith('.cjs') ? load(resolveFrom(filename, name)) : original(name);
    };
    const options = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
    mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: options }).outputText, filename);
    return mod.exports;
  };
  return relative => load(path.join(__dirname, '../src', relative));
}

// ---- the project, the team and the runs ------------------------------------------------------------------------------------------------
const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const TEAM = { conductor: true, lead: 'lead', currentRoles: null, catalog: [], effective: {}, routing: { state: 'trusted' },
  roles: [role('lead', '总指挥'), role('frontend', '前端'), role('designer', '设计师'), role('product', '产品')],
  current: { product: { model: 'claude-sonnet-5-5', effort: 'high' } } };
const NOW = Date.now();
const task = (runId, seat, patch = {}) => ({ id: `dispatch:${runId}`, state: 'running', role: '执行', title: `Task ${runId}`, startedAt: NOW - 60_000, endedAt: null,
  viewable: true, hidden: false, seat, seatSource: 'declared', expected: null, ...patch });
const call = items => ({ agent: 'Claude Code', provider: 'Anthropic', model: 'claude-sonnet-5-5', effort: 'high', fast: false, preparing: 0, running: 0, reviewing: 0, tasks: [], items });
const project = items => ({ id: 'p', name: 'Agentrix', terminals: [{ id: 't1', title: '终端 1', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls: [call(items)] } }] });

let order = 0;
const step = (act, phase, patch = {}) => ({ id: `s${++order}`, at: NOW - 50_000 + order * 1000, endedAt: null, act, phase, status: 'done', count: 1, area: null, phrase: null,
  check: null, items: [], said: null, detail: null, ...patch });
const view = (runId, steps, patch = {}) => {
  const state = patch.state ?? 'running', result = patch.result ?? null;
  return { runId, seat: 'frontend', title: `Task ${runId}`, agent: 'claude', model: 'claude-sonnet-5-5', state, failure: null, startedAt: NOW - 60_000, endedAt: null,
    steps, progress: progressOf(steps, { live: ['starting', 'running', 'waiting'].includes(state), failed: state === 'failed', result }),
    report: null, result, missing: null, revision: 1, omitted: 0, ...patch };
};

// The reading view's parts a talk message is drawn with: its Markdown as plain text and the @ marks as the reading view draws them (the room's own test
// draws them with the real parts).
const feedParts = {
  Markdown: ({ text, ownerAsk, to }) => React.createElement('div', { className: 'md', 'data-owner-ask': ownerAsk }, to ? `@${to}` : null, text),
  CheckTags: ({ passed, failed, onOpen }) => passed + failed > 0 ? React.createElement('div', { className: 'tags', onOpen }, `${passed}/${failed}`) : null,
  replyFiles, FileCards: props => React.createElement('div', { className: 'file-cards', ...props }),
};

// What a click on a path in the report does is the reading view's own, compiled with the window.
function memberSource(hooks) {
  const parts = { ...feedParts }, source = loader(hooks, { '../reading/feed-parts': parts });
  for (const [file, name] of [['reading/reply-links.ts', 'openReplyLink'], ['reading/useReadingPaths.ts', 'useReadingPaths'],
    ['files/file-popup.ts', 'openLinkInPopup'], ['home/delivery.ts', 'withoutDelivery']]) parts[name] = source(`features/${file}`)[name];
  return source;
}

// One stand-in window and document per test, put back when the test ends (after every sidebar it drew is taken down).
const environments = new WeakMap();
function environment(t) {
  if (environments.has(t)) return environments.get(t);
  const listeners = new Map(), env = { events: [], disposers: [], focus: { activeElement: { focus() {}, isConnected: true } } };
  const previous = ['window', 'document', 'addEventListener', 'removeEventListener'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  env.window = { agentrix: null, addEventListener: (type, listener) => listeners.set(type, [...listeners.get(type) ?? [], listener]),
    removeEventListener: (type, listener) => listeners.set(type, (listeners.get(type) ?? []).filter(item => item !== listener)),
    dispatchEvent: event => { env.events.push(event); for (const listener of listeners.get(event.type) ?? []) listener(event); return true; } };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: env.window });
  for (const name of ['addEventListener', 'removeEventListener']) Object.defineProperty(globalThis, name, { configurable: true, value: env.window[name] });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: {}, lang: '' }, addEventListener() {}, removeEventListener() {},
    get activeElement() { return env.focus.activeElement; } } });
  t.after(() => {
    for (const dispose of env.disposers) dispose();
    for (const [name, value] of previous) if (value) Object.defineProperty(globalThis, name, value); else delete globalThis[name];
  });
  environments.set(t, env);
  return env;
}

// One window in a sidebar for project p, its bridge recording reads; the newest sidebar of a test has the bridge. panel also draws the
// member directory the sidebar hands its host.
async function open(t, { items, runs = {}, seat = 'frontend', runId, trigger = null, room = [], panel = false, screen = null }) {
  const ui = renderer(), reads = [], stepListeners = new Set(), env = environment(t), events = env.events, focus = env.focus;
  // screen: how wide the app's window is; without it nothing is known of its width, which reads as narrow.
  if (screen) env.window.matchMedia = query => ({ matches: screen.width >= Number(/min-width: (\d+)px/.exec(query)[1]), addEventListener() {}, removeEventListener() {} });
  env.window.agentrix = {
    routingSeats: () => Promise.resolve(TEAM), onRouting: () => () => {},
    runView: (projectId, id) => { reads.push([projectId, id]); const value = typeof runs[id] === 'function' ? runs[id]() : runs[id]; return Promise.resolve(value ?? null); },
    onRunSteps: callback => { stepListeners.add(callback); return () => stepListeners.delete(callback); },
    // The room's live entries main holds for the project's one pane.
    room: { onEntries: () => () => {}, entries: (projectId, terminalId) => Promise.resolve({ ok: true, value: terminalId === 't1' ? room : [] }) },
  };
  env.disposers.push(() => ui.dispose());
  const source = memberSource(ui.hooks);
  source('shared/i18n.ts').applyLanguage('zh');
  const { AgentSidebar } = source('features/agents/AgentSidebar.tsx'), windowRules = source('features/agents/member-window.ts');
  // The directory is drawn once the team's conductor mode is read; before that the sidebar's panel is the plain calls card.
  const state = { project: project(items), panel: false, popup: null }, { usePopup } = source('features/files/file-popup.ts');
  const Popup = () => { state.popup = usePopup(); return null; };
  ui.mount(() => React.createElement(AgentSidebar, { project: state.project, children: agent => [state.panel ? agent.panel : null, React.createElement(Popup, { key: 'popup' })] }));
  await ui.settle();
  state.panel = panel;
  if (seat) windowRules.openMemberWindow({ projectId: 'p', seat, runId, trigger });
  ui.draw(); await ui.settle();
  return { ui, reads, events, state, focus, source, windowRules, emit: change => { for (const listener of stepListeners) listener(change); },
    redraw: async () => { ui.draw(); await ui.settle(); },
    dialog: () => ui.find(node => node.props.role === 'dialog'),
    tasks: () => ui.all().filter(node => node.props.role === 'tab').map(node => [ui.text(node.children[1]), node.props['aria-selected']]) };
}
const classes = node => String(node?.props.className ?? '').split(' ');

test('the window lists only work in progress, the newest first, and a finished run opened from the conversation alone', async t => {
  const items = [task('a', 'frontend', { startedAt: NOW - 90_000 }), task('b', 'frontend'),
    task('done', 'frontend', { state: 'done', endedAt: NOW - 5_000 })];
  const runs = { a: view('a', [step('read', 'learn')]), b: view('b', [step('edit', 'edit'), step('ask', 'ask', { status: 'running' })], { state: 'waiting' }),
    done: view('done', [step('read', 'learn'), step('report', 'report', { said: '好了' })], { state: 'done', report: '改好了两处。', endedAt: NOW - 5_000 }) };
  const win = await open(t, { items, runs });
  assert.deepEqual(win.tasks(), [['Task b', true], ['Task a', false]], 'only the two in progress; the newest first and chosen');
  assert.ok(!classes(win.dialog()).includes('is-single'), 'two tasks: the task column shows');
  assert.equal(win.ui.text(win.ui.byClass('member-window-tasks')[0].children[0]), '正在做 (2)');
  assert.deepEqual(win.reads, [['p', 'b']], 'only the shown run is read');
  win.ui.all().find(node => node.props.role === 'tab' && node.props['aria-selected'] === false).props.onClick();
  await win.redraw();
  assert.deepEqual(win.tasks(), [['Task b', false], ['Task a', true]], 'a click picks the other task');
  assert.deepEqual(win.reads.at(-1), ['p', 'a']);

  // Opened from the conversation on a run that already finished: that run alone, its report above its steps.
  const chat = await open(t, { items, runs, runId: 'done' });
  assert.ok(classes(chat.dialog()).includes('is-single') && !chat.ui.byClass('member-window-tasks').length, 'no task list');
  assert.equal(chat.ui.text(chat.ui.byClass('member-window-sub')[0]), '从对话里打开的这一次任务');
  const log = chat.ui.text(chat.ui.byClass('member-window-log')[0]);
  assert.ok(log.indexOf('最终汇报') === 0 && log.indexOf('改好了两处。') < log.indexOf('处理过程') && log.indexOf('处理过程') < log.indexOf('写了汇报'), log);
  assert.deepEqual(chat.reads, [['p', 'done']]);
  assert.equal(chat.ui.byClass('member-window-log')[0] && chat.ui.all().find(node => classes(node).includes('member-window-log')).props.ref.current.scrollTop, 0,
    'a finished run opens at its report');
});

test('the task list is one Tab stop; the arrows, Home and End choose a task and take the focus along', async t => {
  const items = ['a', 'b', 'c'].map((id, at) => task(id, 'frontend', { startedAt: NOW - (at + 1) * 10_000 }));
  const win = await open(t, { items, runs: Object.fromEntries(items.map(({ id }) => [id.slice(9), view(id.slice(9), [])])) });
  const focused = [], tabs = win.tasks().map((_, at) => ({ focus: () => focused.push(at) }));
  const stops = () => win.ui.all().filter(node => node.props.role === 'tab').map(node => node.props.tabIndex);
  assert.deepEqual(stops(), [0, -1, -1]);
  for (const [key, at] of [['ArrowRight', 1], ['ArrowLeft', 0], ['ArrowLeft', 2], ['ArrowDown', 0], ['End', 2], ['Home', 0]]) {
    win.ui.find(node => node.props.role === 'tablist').props.onKeyDown({ key, preventDefault() {}, currentTarget: { querySelectorAll: () => tabs } });
    await win.redraw();
    assert.deepEqual([win.tasks().findIndex(([, chosen]) => chosen), focused.at(-1), stops()[at]], [at, at, 0], key);
  }
});

test('one task shows no list, and an idle member shows one sentence and its model with nothing read and no clock', async t => {
  const one = await open(t, { items: [task('a', 'frontend')], runs: { a: view('a', [step('read', 'learn')]) } });
  assert.ok(classes(one.dialog()).includes('is-single') && !one.ui.byClass('member-window-tasks').length, 'one task: no list');
  assert.equal(one.ui.text(one.ui.find(node => node.type === 'h2')), 'Task a');
  one.ui.dispose();

  const { setInterval: interval } = globalThis;
  let ticking = 0;
  globalThis.setInterval = (...args) => { ticking++; return interval(...args); };
  t.after(() => { globalThis.setInterval = interval; });
  const idle = await open(t, { items: [], seat: 'product' });
  assert.equal(idle.ui.text(idle.ui.byClass('member-window-idle')[0]), '现在没有在做的任务模型 Sonnet 5.5', 'one sentence and the seat’s model');
  assert.deepEqual([idle.reads, ticking], [[], 0], 'nothing is read and nothing ticks');
  const chat = await open(t, { items: [], seat: 'product', runId: 'old', runs: { old: view('old', [step('read', 'learn')], { state: 'done', endedAt: NOW - 1000 }) } });
  assert.ok(chat.ui.text(chat.dialog()).includes('读了 1 个文件'));
  assert.equal(ticking, 0, 'a finished run shown alone holds no clock either');
});

test('the head says what runs beside what was chosen, and never what was asked for as what runs', async t => {
  const chosen = { model: 'claude-opus-5-5', effort: 'high', fast: false }, lines = async (patch, reported = {}) => {
    const win = await open(t, { items: [], runs: { a: view('a', []) }, seat: null });
    win.state.project.terminals[0].agentUsage.calls = [{ ...call([task('a', 'frontend', patch)]), ...reported }];
    win.windowRules.openMemberWindow({ projectId: 'p', seat: 'frontend' }); await win.redraw();
    const texts = win.ui.byClass('member-window-who')[0].children.filter(node => node.type === 'small').map(node => win.ui.text(node));
    win.ui.dispose(); return texts;
  };
  assert.deepEqual(await lines({ expected: chosen }), ['Claude Code · Sonnet 5.5 · 高', '设置的是 Opus 5.5，实际运行的是 Sonnet 5.5。']);
  assert.deepEqual(await lines({ expected: chosen }, { model: 'claude-opus-5-5', effort: 'low' }), ['Claude Code · Opus 5.5 · 低', '设置的是 Opus 5.5 · 高，实际运行的是 Opus 5.5 · 低。']);
  assert.deepEqual(await lines({ expected: chosen }, { model: 'claude-opus-5-5' }), ['Claude Code · Opus 5.5 · 高']);
  assert.deepEqual(await lines({ expected: chosen }, { model: 'claude-opus-5-5', effort: null }), ['Claude Code · Opus 5.5 · 思考强度未报告']);
  assert.deepEqual(await lines({ expected: chosen, declared: chosen, state: 'starting' }, chosen), ['Claude Code · Opus 5.5（未确认） · 思考强度未报告']);
});

test('a run that ends while the window is open puts its report or reason on top and keeps its steps', async t => {
  const steps = [step('read', 'learn', { count: 2, items: ['a.ts', 'b.ts'], area: 'agents' }), step('edit', 'edit', { items: ['a.ts'] })];
  const item = task('a', 'frontend'), runs = { a: view('a', steps) };
  const win = await open(t, { items: [item], runs });
  assert.equal(win.ui.byClass('member-window-report').length, 0, 'no report while it runs');
  const log = win.ui.all().find(node => classes(node).includes('member-window-log'));
  assert.equal(log.props.ref.current.scrollTop, 1000, 'a running task opens at its latest step');

  assert.match(win.ui.text(win.ui.byClass('member-window-who')[0]), /Sonnet 5\.5 · 高$/, 'the head says the thinking level in words');

  // It finishes: main's list drops it (a clean end leaves after 3 s) and its record now has the report.
  win.state.project.terminals[0].agentUsage.calls[0].items = [];
  runs.a = view('a', [...steps, step('report', 'report')], { state: 'done', report: '两个文件已改好。', endedAt: NOW, revision: 2 });
  win.emit({ runId: 'a', revision: 2, current: null });
  await win.redraw();
  const text = win.ui.text(win.ui.byClass('member-window-log')[0]);
  assert.ok(text.startsWith('最终汇报两个文件已改好。') && text.includes('读了 agents 的 2 个文件') && text.includes('改了 a.ts'), text);
  assert.equal(win.ui.text(win.ui.byClass('member-window-tag')[0]).startsWith('完成'), true);
  assert.equal(log.props.ref.current.scrollTop, 0, 'the report comes into view');

  // A failure: the reason, from main's list, on top of the steps.
  const failing = task('f', 'frontend'), fail = { f: view('f', steps) };
  const other = await open(t, { items: [failing], runs: fail });
  Object.assign(failing, { endedAt: NOW, failure: { reason: 'error', exitCode: 2 } });
  fail.f = view('f', steps, { state: 'failed', failure: { reason: 'error', detail: null }, endedAt: NOW });
  await other.redraw();
  const failed = other.ui.text(other.ui.byClass('member-window-log')[0]);
  assert.ok(failed.startsWith('最终汇报 · 没做完出错退出（代码 2）') && failed.includes('改了 a.ts'), failed);
  assert.equal(other.ui.text(other.ui.find(node => node.type === 'h2')), 'Task f', 'the ended task stays shown until the window closes');
});

// The owner saw a report's tables as lines of bars: its words are laid out by the conversation's Markdown, as written, and its controls work here too.
test('the final report is laid out by the conversation’s Markdown, its words unchanged, its code and links usable and its stops in the Tab order', async t => {
  const report = '两项里一项没过。\n\n| 检查 | 结果 |\n| --- | --- |\n| 登录页 | ++通过++ |\n\n- 第一条\n- 第二条\n\n```js\nrun();\n```';
  const runs = { done: view('done', [step('report', 'report')], { state: 'done', report, endedAt: NOW, result: { edited: 1, checks: { passed: 2, failed: 1 } } }) }, win = await open(t, { items: [], runs, runId: 'done' });
  const [words] = win.ui.byClass('member-window-report-text'), [body] = win.ui.byClass('room-report-body');
  assert.ok(classes(words).includes('conversation-feed') && words.props['data-agent'] === 'claude', 'a feed of its own: the type and list marks of a reply');
  const rest = report.slice(report.indexOf('|'));
  assert.deepEqual([words.children.length, words.children[0] === body, body.children.map(node => [node.props.className, win.ui.text(node)])],
    [1, true, [['room-report-lead', '两项里一项没过。'], ['tags', '2/1'], ['room-report-points', rest]]], 'laid out as the room’s report is');
  assert.equal(win.ui.byClass('tags')[0].props.onOpen, undefined, 'its tags open nothing: the window is open');

  const calls = [], answers = [{ ok: false, error: '剪贴板正忙。' }, { ok: true }];
  Object.assign(globalThis.window.agentrix, { copy: text => { calls.push(['copy', text]); return Promise.resolve(answers.shift()); },
    openLink: (id, href) => { calls.push(['open', id, href]); return Promise.resolve({ ok: true, value: { kind: 'external' } }); } });
  const frame = { querySelector: () => ({ textContent: 'run();' }), classList: { toggle: () => true } };
  const part = (selector, extra) => { const node = { textContent: '', closest: name => name === selector ? node : name === '.reading-code' ? frame : null, ...extra }; return node; };
  const click = async target => { let held = false; words.props.onClick({ target, preventDefault: () => { held = true; } }); await win.redraw(); return held; };
  const copy = part('[data-copy-code]', { textContent: '复制' }), source = part('[data-code-source]'), alert = () => win.ui.text(win.ui.byClass('member-window-error'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await click(copy);
  assert.deepEqual([copy.textContent, alert()], ['复制', '剪贴板正忙。'], 'a copy that failed says why');
  await click(copy);
  assert.deepEqual([copy.textContent, alert()], ['已复制', '']);
  t.mock.timers.tick(1400);
  await click(source);
  assert.deepEqual([copy.textContent, source.textContent], ['复制', '预览']);
  const link = href => part('a[href]', { getAttribute: () => href });
  assert.deepEqual([await click(link('https://example.com/a')), await click(link(''))], [true, true], 'the window itself never follows a link');
  assert.deepEqual(calls, [['copy', 'run();'], ['copy', 'run();'], ['open', 'p', 'https://example.com/a']]);

  const focused = [], stop = (tagName, wide = 0) => ({ tagName, scrollWidth: 100 + wide, clientWidth: 100, focus() { focused.push(this); } });
  const first = stop('BUTTON'), table = stop('TABLE', 50), box = win.dialog();
  box.props.ref.current.querySelectorAll = () => [first, table, stop('TABLE')];
  win.focus.activeElement = table;
  box.props.onKeyDown({ key: 'Tab', preventDefault() {} });
  assert.deepEqual(focused, [first], 'a table that scrolls sideways is the last stop, one that fits is none');
});

test('the final report drops the lead’s @ it opens with, marks a paragraph calling the owner and shows the files it names under a file’s own popup', async t => {
  const report = '@总指挥：改好了，见 `shots/a.png`。\n\n@主人 要发布吗？';
  const runs = { done: view('done', [step('report', 'report')], { state: 'done', report, endedAt: NOW }),
    other: view('other', [step('report', 'report')], { state: 'done', report: '@总指挥部 已通知。', endedAt: NOW }) };
  const win = await open(t, { items: [], runs, runId: 'done' }), [laid] = win.ui.byClass('room-report-body'), [cards] = win.ui.byClass('file-cards');
  assert.deepEqual([win.ui.text(laid), win.ui.byClass('md').map(node => node.props['data-owner-ask'])], ['改好了，见 `shots/a.png`。@主人 要发布吗？', [true, true]]);
  assert.deepEqual([cards.props.files, cards.props.projectId, cards.props.compact, cards.props.quiet], [['shots/a.png'], 'p', true, true]);
  cards.props.onError('无法预览此文件。'); await win.redraw();
  assert.equal(win.ui.text(win.ui.byClass('member-window-error')), '无法预览此文件。', 'a card that cannot open says why');
  const popup = Number(readCss('src/features/files/file-popup.css').rule('.file-popup-overlay')['z-index']);
  assert.ok(win.ui.byClass('member-window-overlay')[0].props.style.zIndex < popup, 'the file opens over the window, not behind it');
  const plain = await open(t, { items: [], runs, runId: 'other' });
  assert.deepEqual([plain.ui.text(plain.ui.byClass('md')), plain.ui.byClass('file-cards').length], ['@总指挥部 已通知。', 0], 'a longer name is not the lead’s');
});

test('a file the report links opens in the file tree or over the window, a modifier click shows it, and its closing 【交付】 block is left out but for its files', async t => {
  const report = '@总指挥：改好了。\n\n【交付】\n问题：打不开\n原因：没接上\n结果：见 `shots/a.png`';
  const runs = { done: view('done', [step('report', 'report')], { state: 'done', report, endedAt: NOW }) }, win = await open(t, { items: [], runs, runId: 'done' });
  assert.equal(win.ui.text(win.ui.byClass('md')), '改好了。');
  assert.deepEqual(win.ui.byClass('file-cards')[0].props.files, ['shots/a.png'], 'the file only the block names keeps its card');

  const calls = [], [words] = win.ui.byClass('member-window-report-text'), said = () => win.ui.text(win.ui.byClass('member-window-error'));
  let opened = { ok: true, value: { kind: 'file', path: 'src/a.ts' } };
  Object.assign(globalThis.window.agentrix, { openLink: (id, path) => { calls.push(['open', id, path]); return Promise.resolve(opened); },
    revealPath: (id, path) => { calls.push(['reveal', id, path]); return Promise.resolve({ ok: false, error: '找不到。' }); } });
  const link = path => { const node = { dataset: { readingPath: path }, getAttribute: () => path, closest: name => name === 'a[href]' || name === '[data-reading-path]' ? node : null }; return node; };
  const click = async (path, ctrlKey = false) => {
    let stopped = false;
    const event = { target: link(path), button: 0, ctrlKey, metaKey: false, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() { stopped = true; } };
    words.props.onClickCapture(event);
    if (!stopped) words.props.onClick(event);
    await win.redraw();
  };
  await click('src/a.ts:3');
  assert.deepEqual([calls.splice(0), win.state.popup], [[['open', 'p', 'src/a.ts:3']], { kind: 'file', projectId: 'p', path: 'src/a.ts' }], 'with no file tree open, over the window');
  await click('shots/a.png', true);
  assert.deepEqual([calls.splice(0), win.state.popup], [[], { kind: 'image', projectId: 'p', path: 'shots/a.png' }], 'a modifier click previews a picture');
  await click('src/a.ts', true);
  assert.deepEqual([calls.splice(0), said()], [[['reveal', 'p', 'src/a.ts']], '找不到。'], 'and shows any other file in the file manager, or says why not');
  opened = { ok: false, error: '不在项目里。' };
  await click('../b.ts');
  assert.equal(said(), '不在项目里。', 'a file that cannot open says why');
});

test('stages show now, stopped and the end point, a phase entered twice says 第 N 次 with its 经过 line, and the counts follow the run', async t => {
  const back = [step('read', 'learn', { items: ['a.ts'] }), step('edit', 'edit', { items: ['a.ts'] }),
    step('check', 'check', { status: 'failed', phrase: '运行测试', check: { key: 'tests', passed: 13, failed: 1 } }),
    step('say', null, { said: '有一项没过' }), step('edit', 'edit', { items: ['a.ts'], status: 'running' })];
  const win = await open(t, { items: [task('a', 'frontend')], runs: { a: view('a', back) } });
  const stages = win.ui.byClass('member-window-stages')[0].children.map(node => [classes(node)[0], win.ui.text(node)]);
  assert.deepEqual(stages, [['is-passed', '了解情况1 步'], ['is-now', '改文件第 2 次'], ['is-passed', '跑检查1 步'], ['is-end', '写汇报终点']]);
  assert.equal(win.ui.text(win.ui.byClass('member-window-route')[0]), '经过 了解情况 › 改文件 › 跑检查 › 改文件（第 2 次）');
  assert.equal(win.ui.find(node => node.type === 'b' && win.ui.text(node) === '改文件（第 2 次）') !== undefined, true, 'the stretch in progress is marked');
  assert.deepEqual(win.ui.byClass('member-window-counts')[0].children.map(node => [win.ui.text(node), node.props.className]),
    [['改了 1 个文件', undefined], ['检查 1 项 · 1 项没过', 'is-bad'], ['读了 1 个文件', undefined]]);
  const titles = win.ui.byClass('member-window-stage').map(node => win.ui.text(node));
  assert.deepEqual(titles, ['了解情况', '改文件', '跑检查', '改文件 · 第 2 次'], 'the steps are grouped under each stretch');
  assert.ok(win.ui.text(win.dialog()).includes('运行测试：13 项通过、1 项没过'));

  const { stageMarks, routeOf, countWords } = win.windowRules, tr = win.source('shared/i18n.ts').t;
  const stopped = progressOf([step('read', 'learn'), step('check', 'check', { status: 'failed', check: { key: 'k', passed: null, failed: null } })], { live: false, failed: true });
  assert.deepEqual(stageMarks(stopped, tr).map(mark => [mark.state, mark.note]), [['passed', '1 步'], ['stopped', '停在这里']], 'a failed run stops where it was');
  assert.equal(routeOf(stopped, tr), null, 'no phase entered twice: no 经过 line');
  const acts = { learn: 'read', edit: 'edit', check: 'check' };
  const long = progressOf(['learn', 'edit', 'check', 'edit', 'check', 'edit', 'check', 'edit'].map(phase => step(acts[phase], phase)), { live: true, failed: false });
  assert.deepEqual([routeOf(long, tr).cut, routeOf(long, tr).parts.length], [true, 6], 'the last six stretches, the rest cut');
  assert.deepEqual([59_000, 60_000].map(elapsed => countWords([], elapsed, tr).map(word => word.text)), [['刚开始'], []], 'only the first minute is 刚开始');
  assert.deepEqual(countWords([{ key: 'looked', value: 3, failed: 0 }, { key: 'researched', value: 2, failed: 0 }, { key: 'commands', value: 1, failed: 0 }], 3_600_000, tr).map(word => word.text),
    ['看了 3 处界面', '查了 2 项资料', '运行了 1 条命令']);
  const fresh = await open(t, { items: [task('n', 'frontend', { startedAt: Date.now() - 5_000 })], runs: { n: view('n', []) } });
  assert.equal(fresh.ui.text(fresh.ui.byClass('member-window-counts')[0]), '刚开始');
});

test('a run minutes old with nothing counted has no 刚开始; its head says its state once, the title’s tag keeping the time, and a step and a message one form of the time', async t => {
  const startedAt = Date.now() - 367_000, morning = new Date(2026, 0, 5, 7, 2).getTime(), say = step('say', null, { said: '正在核对窗口。', at: morning });
  const fe = speaker('frontend', 'm', '前端'), room = [sent('m', 'frontend'),
    record('talk:m1', morning + 360_000, fe, { kind: 'role-talk', askId: 'm1', from: fe, to: speaker('backend', 'b', '后端'), question: '用哪种颜色？', answer: null })];
  const shown = async patch => {
    const win = await open(t, { items: [task('m', 'frontend', { startedAt, ...patch })], runs: { m: view('m', [say], { startedAt }) }, room });
    const word = name => win.ui.text(win.ui.byClass(name)[0]).replace(/[\d:]+$/, '');
    return { win, words: [word('member-window-status'), word('member-window-tag')] };
  };
  const { win, words } = await shown({});
  assert.deepEqual(win.ui.byClass('member-window-counts'), []);
  assert.deepEqual(words, ['运行中', ''], 'the head says it; the tag beside the title has only its time');
  assert.deepEqual((await shown({ state: 'starting' })).words, ['启动中', '']);
  const times = win.ui.all(win.ui.byClass('member-window-log')[0]).filter(node => node.type === 'time').map(node => win.ui.text(node));
  assert.deepEqual(times, ['07:02', '07:08']);
});

test('a step cut off before it ended is a grey square that says 已中断; a real failure keeps its cross, and the counts take both as before', async t => {
  const check = (key, status) => step('check', 'check', { status, phrase: '运行测试', check: { key, passed: null, failed: null } });
  const steps = [check('a', 'interrupted'), check('b', 'failed'), step('edit', 'edit', { status: 'interrupted', items: ['a.ts'] })];
  const win = await open(t, { items: [task('m', 'frontend')], runs: { m: view('m', steps) } });
  const marks = win.ui.byClass('member-window-mark').map(node => node.props.className.split(' ').at(-1));
  assert.deepEqual(marks, ['is-cut', 'is-bad', 'is-cut']);
  const { stepText } = win.windowRules, tr = win.source('shared/i18n.ts').t;
  assert.deepEqual(steps.map(item => stepText(item, tr)), ['运行测试，已中断', '运行测试，没过', '改了 a.ts，已中断']);
  const countsOf = list => progressOf(list, { live: true, failed: false }).counts;
  assert.deepEqual(countsOf(steps), countsOf(steps.map(item => ({ ...item, status: 'failed' }))), 'no number changes');
});

// The whole way: Claude's own records, the helper's fold and frames, main's check on them, the database and its reader, the drawn window.
test('a command cut off and one still running when its run ends reach the window as 已中断, from the assistant’s records to the drawn step', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-window-cut-')), runId = randomUUID(), frames = [];
  initMemoryTestGit(dir);
  const db = openMemoryDb(path.join(dir, 'memory.db')), writer = createMemoryWriter(db, { spoolDir: null });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  writer.createRun({ run_id: runId, title: 'Task', description: 'Brief', agent: 'claude', seat: 'frontend', requested_model: 'm', started_at: NOW - 60_000 });
  writer.confirmRun(runId, { at: NOW - 59_000, model: 'm' });
  const tracker = createStepTracker({ id: runId, cwd: dir, env: {}, send: frame => frames.push(frame) });
  const normalize = createNormalizer((type, payload, extra) => tracker.accept({ type, payload, itemId: extra?.itemId, occurredAtMs: extra?.occurredAtMs, receivedAtMs: NOW, replay: false }));
  const use = (id, command) => normalize({ type: 'assistant', uuid: id, message: { id, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const result = (id, extra) => normalize({ type: 'user', uuid: `r-${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: '', ...extra }] } });
  use('cut', 'node --test a.test.cjs'); result('cut', { interrupted: true });
  use('bad', 'node --test b.test.cjs'); result('bad', { is_error: true, content: 'Exit code 1' });
  use('open', 'node --test c.test.cjs');
  tracker.flush(NOW);
  for (const frame of frames) { assert.equal(validDispatch(frame), true); appendRunSteps(db, runId, frame.steps, frame.removed); }
  writer.finalizeRun({ run_id: runId, reason: 'killed', answer_text: '', ended_at: NOW });
  const shown = createMemoryReader(db).runView(runId);
  assert.deepEqual(shown.steps.map(item => item.status), ['interrupted', 'failed', 'interrupted']);
  assert.deepEqual(shown.progress.counts, [{ key: 'checks', value: 3, failed: 2 }]);
  const win = await open(t, { items: [], runs: { [runId]: shown }, runId }), lines = win.ui.byClass('member-window-step').map(node => win.ui.text(node));
  assert.deepEqual(win.ui.byClass('member-window-mark').map(node => node.props.className.split(' ').at(-1)), ['is-cut', 'is-bad', 'is-cut']);
  assert.deepEqual(lines.map(line => /运行测试，(已中断|没过|通过)/.exec(line)?.[1]), ['已中断', '没过', '已中断']);
  const ask = win.windowRules.stepText(step('ask', 'ask', { status: 'interrupted' }), win.source('shared/i18n.ts').t);
  assert.equal(ask, '在等你确认，已中断', 'an unanswered question is not told as answered');
});

test('a memory step reads as the note kept, updated or taken back; a step without one reads as before', async t => {
  const steps = [
    step('tool', 'learn', { phrase: 'memory_remember', memory: { call: 'remember', key: 'release-flow', summary: '只发 beta', updated: false } }),
    step('tool', 'learn', { phrase: 'memory_remember', memory: { call: 'remember', key: 'release-flow', summary: '稳定版要主人同意', updated: true } }),
    step('tool', 'learn', { phrase: 'memory_recall', memory: { call: 'recall', key: 'release-flow' } }),
    step('tool', 'learn', { phrase: 'web_fetch' })];
  const win = await open(t, { items: [task('m', 'frontend')], runs: { m: view('m', steps) } });
  const log = win.ui.text(win.ui.byClass('member-window-log')[0]);
  for (const line of ['已记住：release-flow — 只发 beta', '已更新记忆：release-flow — 稳定版要主人同意', '取回记忆：release-flow', '用了工具 web_fetch']) assert.ok(log.includes(line), `${line} in ${log}`);
  assert.doesNotMatch(log, /memory_remember|memory_recall/, 'a memory call is never drawn as a plain tool');
  const { stepText } = win.windowRules, tr = win.source('shared/i18n.ts').t;
  assert.deepEqual(steps.map(item => stepText(item, tr)),
    ['已记住：release-flow — 只发 beta', '已更新记忆：release-flow — 稳定版要主人同意', '取回记忆：release-flow', '用了工具 web_fetch']);
});

test('the log follows new steps at its end; scrolled up, it counts them on a button instead, and reads again only on a newer revision of its run', async t => {
  const steps = [step('read', 'learn'), step('edit', 'edit', { items: ['a.ts'] })], runs = { a: view('a', steps) };
  const win = await open(t, { items: [task('a', 'frontend')], runs });
  const node = () => win.ui.all().find(item => classes(item).includes('member-window-log'));
  const scroller = node().props.ref.current;
  win.emit({ runId: 'other', revision: 9, current: 'edit' });
  win.emit({ runId: 'a', revision: 1, current: 'edit' });
  await win.redraw();
  assert.equal(win.reads.length, 1, 'another run’s change and an old revision read nothing');

  runs.a = view('a', [...steps, step('check', 'check', { status: 'ok' })], { revision: 2 });
  scroller.scrollHeight = 1200;
  win.emit({ runId: 'a', revision: 2, current: 'check' });
  await win.redraw();
  assert.deepEqual([win.reads.length, scroller.scrollTop], [2, 1200], 'at the end: one read, and the log follows');

  scroller.scrollTop = 100;
  node().props.onScroll({ currentTarget: scroller });
  runs.a = view('a', [...runs.a.steps, step('say', null, { said: '再看一处' }), step('look', 'look', { status: 'running' })], { revision: 3 });
  scroller.scrollHeight = 1500;
  win.emit({ runId: 'a', revision: 3, current: 'look' });
  await win.redraw();
  const jump = win.ui.byClass('member-window-jump')[0];
  assert.deepEqual([scroller.scrollTop, win.ui.text(jump)], [100, '2 个新步骤'], 'scrolled up: the log stays put and counts the new steps');
  jump.props.onClick();
  await win.redraw();
  assert.deepEqual([scroller.scrollTop, win.ui.byClass('member-window-jump').length], [1500, 0], 'the button goes to the newest step and leaves');

  const { logAfterSteps, logScrolled, LOG_START } = win.windowRules;
  assert.equal(logAfterSteps(LOG_START, 3), LOG_START, 'following: nothing to count');
  assert.deepEqual(logAfterSteps(logScrolled(LOG_START, false), 2), { following: false, unread: 2 });
  assert.equal(logScrolled({ following: false, unread: 4 }, true), LOG_START, 'back at the end: following again');
});

test('in a wide window the steps stand at the left and the latest words or the report at the right, each scrolling by itself; a narrow one is as before', async t => {
  const words = [step('read', 'learn'), step('say', null, { said: '先改样式。' }), step('edit', 'edit', { items: ['a.ts'] }), step('say', null, { said: '再看测试。' })];
  const item = task('a', 'frontend'), runs = { a: view('a', words) }, screen = { width: 1440 }, win = await open(t, { items: [item], runs, screen });
  const panes = () => win.ui.byClass('member-window-log'), scroller = () => panes()[0].props.ref.current, split = () => win.ui.byClass('is-split').length;
  assert.deepEqual([classes(win.dialog()).includes('is-wide'), split(), panes().length], [true, 1, 2]);
  assert.deepEqual([win.ui.text(panes()[1]), panes().map(node => node.props.tabIndex)], ['最近说的话再看测试。', [0, 0]], 'the newest words, and the keys scroll either side');
  assert.equal(win.ui.all(panes()[1]).filter(node => classes(node).includes('member-window-step')).length, 0);
  assert.equal(scroller().scrollTop, 1000, 'at the latest step');

  // Scrolled up: new steps leave the left alone, and new words come in at the right from their start.
  scroller().scrollTop = 100; panes()[0].props.onScroll({ currentTarget: scroller() }); panes()[1].props.ref.current.scrollTop = 40;
  runs.a = view('a', [...words, step('say', null, { said: '好了。' })], { revision: 2 });
  win.emit({ runId: 'a', revision: 2, current: 'edit' }); await win.redraw();
  assert.deepEqual([scroller().scrollTop, panes()[1].props.ref.current.scrollTop, win.ui.text(panes()[1])], [100, 0, '最近说的话好了。']);
  item.endedAt = NOW; item.state = 'done';
  runs.a = view('a', [...runs.a.steps, step('report', 'report')], { state: 'done', report: '两处都改好了。', endedAt: NOW, revision: 3 });
  await win.redraw();
  assert.ok(win.ui.text(panes()[1]).startsWith('最终汇报两处都改好了。') && !win.ui.text(panes()[0]).includes('最终汇报'));
  assert.deepEqual([scroller().scrollTop, win.ui.text(win.ui.byClass('member-window-jump')[0])], [100, '2 个新步骤'], 'the report moves nothing the reader reads');

  screen.width = 1024; await win.redraw();
  assert.deepEqual([classes(win.dialog()).includes('is-wide'), split(), panes().length], [false, 0, 1]);
  assert.match(win.ui.text(panes()[0]), /^最终汇报两处都改好了。用时 [\d:]+处理过程/, 'one under the other again');
  const quiet = await open(t, { items: [task('q', 'frontend')], runs: { q: view('q', [step('read', 'learn')]) }, screen: { width: 1440 } });
  assert.deepEqual([quiet.ui.byClass('is-split').length, quiet.ui.byClass('member-window-log').length], [0, 1], 'nothing said yet: no empty side');
  const idle = await open(t, { items: [], seat: 'product', screen: { width: 1440 } });
  assert.ok(!classes(idle.dialog()).includes('is-wide'), 'no task: the small window');
});

test('in a wide window the reader at the end follows the steps through the run’s end', async t => {
  const item = task('a', 'frontend'), steps = [step('read', 'learn'), step('say', null, { said: '在看。' })], runs = { a: view('a', steps) };
  const win = await open(t, { items: [item], runs, screen: { width: 1440 } }), scroller = win.ui.byClass('member-window-log')[0].props.ref.current;
  item.endedAt = NOW; item.state = 'done'; scroller.scrollHeight = 1300;
  runs.a = view('a', [...steps, step('report', 'report')], { state: 'done', report: '好了。', endedAt: NOW, revision: 2 });
  await win.redraw();
  assert.equal(scroller.scrollTop, 1300);
});

// Main's list says a run ended before its record is read again: the record still says it runs.
test('a run that ended shows no stage in progress, no end point ahead and no step still running, whatever its record says yet', async t => {
  const steps = [step('read', 'learn'), step('check', 'check', { status: 'running', phrase: '运行测试' })];
  for (const [failure, last] of [[undefined, ['is-passed', '跑检查1 步']], [{ reason: 'error', exitCode: 1 }, ['is-stopped', '跑检查停在这里']]]) {
    const win = await open(t, { items: [task('a', 'frontend', { state: 'done', endedAt: NOW, failure })], runs: { a: view('a', steps) }, runId: 'a' });
    const stages = win.ui.byClass('member-window-stages')[0].children;
    assert.deepEqual(stages.map(node => [classes(node)[0], win.ui.text(node)]), [['is-passed', '了解情况1 步'], last]);
    assert.ok(stages.every(node => !node.props['aria-current']));
    assert.deepEqual([win.ui.byClass('is-run').length, win.ui.text(win.ui.byClass('is-cut')[0])], [0, '运行测试，已中断' + win.windowRules.clockOf(steps[1].at)]);
  }
});

test('停止 is a button with its word while the member works', async t => {
  const win = await open(t, { items: [task('a', 'frontend')], runs: { a: view('a', []) } });
  const button = win.ui.find(node => node.type === 'button' && node.props['aria-label'] === '停止：Task a');
  assert.deepEqual([win.ui.text(button), classes(button).includes('button')], ['停止', true]);
});

test('a run main holds no record of is read once per newer revision pushed: never again on its own, once more for a push that came while reading', async t => {
  const runs = { a: () => null };
  const win = await open(t, { items: [task('a', 'frontend')], runs });
  win.emit({ runId: 'a', revision: 2, current: 'edit' });
  await win.redraw();
  win.emit({ runId: 'a', revision: 2, current: 'edit' });
  await win.redraw();
  assert.deepEqual(win.reads, [['p', 'a'], ['p', 'a']], 'a null answer reads no more, and the same revision again reads nothing');
  let pushed = false;
  runs.a = () => { if (!pushed) { pushed = true; win.emit({ runId: 'a', revision: 4, current: 'edit' }); } return null; };
  win.emit({ runId: 'a', revision: 3, current: 'edit' });
  await win.redraw();
  assert.equal(win.reads.length, 4, 'a newer push while a read is out reads once more after it, then stops');
});

test('Esc or the close button returns focus to what opened the window, only this project opens it, and @ puts the member in the composer', async t => {
  let focused = 0;
  const card = { focus() { focused++; }, isConnected: true };
  const win = await open(t, { items: [task('a', 'frontend')], runs: { a: view('a', []) }, trigger: card });
  win.dialog().props.onKeyDown({ key: 'Escape', preventDefault() {} });
  await win.redraw();
  assert.deepEqual([win.dialog(), focused], [undefined, 1], 'Esc closes and focus returns to the card');

  win.windowRules.openMemberWindow({ projectId: 'other', seat: 'frontend' });
  await win.redraw();
  assert.equal(win.dialog(), undefined, 'another project’s request is not this sidebar’s');

  let composer = 0;
  win.focus.activeElement = { focus() { composer++; }, isConnected: true };
  win.windowRules.openMemberWindow({ projectId: 'p', seat: 'frontend', runId: 'a' });
  await win.redraw();
  win.ui.find(node => node.props['data-close'] !== undefined && node.type === 'button').props.onClick();
  await win.redraw();
  assert.deepEqual([win.dialog(), composer], [undefined, 1], 'without a trigger, focus returns to what had it when the window opened');

  win.windowRules.openMemberWindow({ projectId: 'p', seat: 'frontend', trigger: card });
  await win.redraw();
  win.ui.find(node => node.type === 'button' && node.props['aria-label'] === '在群聊里 @ 前端').props.onClick();
  await win.redraw();
  assert.deepEqual(win.events.filter(event => event.type === 'agentrix:room-mention').map(event => event.detail), [{ projectId: 'p', action: 'add', seat: 'frontend' }]);
  assert.equal(win.dialog(), undefined, '@ closes the window; there is no message box in it');
  assert.equal(focused, 1, 'focus goes to the composer, not back to the card');
});

test('a terminal added or removed leaves the member window on the task it shows; asked for again it opens anew, and another project closes it', async t => {
  const items = [task('a', 'frontend', { startedAt: NOW - 90_000 }), task('b', 'frontend')];
  const win = await open(t, { items, runs: { a: view('a', []), b: view('b', []) } }), one = win.state.project;
  const two = { ...one, terminals: [...one.terminals, { id: 't2', title: '终端 2', agent: 'claude', cliActive: false, prompts: [], agentUsage: { calls: [] } }] };
  const show = async next => { win.state.project = next; await win.redraw(); };
  win.ui.find(node => node.props.role === 'tab' && !node.props['aria-selected']).props.onClick(); await win.redraw();
  for (const [how, next] of [['added', two], ['removed', one]]) {
    await show(next);
    assert.deepEqual(win.tasks(), [['Task b', false], ['Task a', true]], `a terminal ${how}`);
  }
  win.windowRules.openMemberWindow({ projectId: 'p', seat: 'frontend' }); await win.redraw();
  assert.deepEqual(win.tasks(), [['Task b', true], ['Task a', false]], 'a new request is a new window, on the newest task');
  for (const next of [{ ...one, id: 'q' }, one]) { await show(next); assert.equal(win.dialog(), undefined, `project ${next.id} shown`); }
});

// The member window over the overview's cards; its bridge records the runs read.
async function overview(t, projects) {
  const ui = renderer(), env = environment(t), reads = [], state = { projects };
  env.window.agentrix = { routingSeats: () => Promise.resolve(TEAM), onRouting: () => () => {}, onRunSteps: () => () => {},
    runView: (projectId, id) => { reads.push([projectId, id]); return Promise.resolve(view(id, [step('read', 'learn')])); },
    room: { onEntries: () => () => {}, entries: () => Promise.resolve({ ok: true, value: [] }) } };
  env.disposers.push(() => ui.dispose());
  const source = memberSource(ui.hooks);
  source('shared/i18n.ts').applyLanguage('zh');
  const { OverviewMemberWindow } = source('features/agents/AgentSidebar.tsx'), { openMemberWindow } = source('features/agents/member-window.ts');
  ui.mount(() => React.createElement(OverviewMemberWindow, { projects: state.projects }));
  await ui.settle();
  return { ui, env, reads, state, openMemberWindow, dialog: () => ui.find(node => node.props.role === 'dialog'), shown: async () => { ui.draw(); await ui.settle(); } };
}

test('on the overview another project added or removed leaves the member window open; its own project’s removal closes it for good', async t => {
  const own = project([task('a', 'frontend')]), other = { ...own, id: 'q', name: 'Other' };
  const { state, openMemberWindow, dialog, shown } = await overview(t, [own]);
  let focused = 0;
  const line = { focus() { focused++; }, isConnected: true }, ask = () => openMemberWindow({ projectId: 'p', seat: 'frontend', runId: 'a', trigger: line });
  ask(); await shown();
  for (const projects of [[own, other], [own]]) {
    state.projects = projects; await shown();
    assert.ok(dialog(), `${projects.length} projects`);
  }
  dialog().props.onKeyDown({ key: 'Escape', preventDefault() {} }); await shown();
  assert.deepEqual([dialog(), focused], [undefined, 1], 'Esc still gives focus back to the run line');
  ask(); await shown();
  for (const projects of [[other], [own, other]]) {
    state.projects = projects; await shown();
    assert.equal(dialog(), undefined, projects.map(({ id }) => id).join());
  }
});

test('on the overview a small card’s run line opens its member’s window for its own project, and closing it gives focus back to the line', async t => {
  const { ui, env, reads, openMemberWindow, dialog, shown } = await overview(t, [project([task('a', 'frontend')])]);
  let focused = 0;
  const line = { focus() { focused++; }, isConnected: true };
  openMemberWindow({ projectId: 'other', seat: 'frontend', trigger: line });
  await shown();
  assert.equal(dialog(), undefined, 'a project the overview does not list opens nothing');
  openMemberWindow({ projectId: 'p', seat: 'frontend', runId: 'a', trigger: line });
  await shown();
  assert.deepEqual([ui.text(ui.find(node => node.type === 'h2')), reads], ['Task a', [['p', 'a']]]);
  dialog().props.onKeyDown({ key: 'Escape', preventDefault() {} });
  await shown();
  assert.deepEqual([dialog(), focused], [undefined, 1], 'Esc closes it and focus returns to the run line');
  openMemberWindow({ projectId: 'p', seat: 'frontend', trigger: line });
  await shown();
  ui.find(node => node.type === 'button' && node.props['aria-label'] === '在群聊里 @ 前端').props.onClick();
  await shown();
  assert.deepEqual(env.events.filter(event => event.type !== 'agentrix:member-window').map(event => [event.type, event.detail]),
    [['agentrix:room-mention', { projectId: 'p', action: 'add', seat: 'frontend' }]], '@ asks the card’s composer and nothing else');
  assert.deepEqual([dialog(), focused], [undefined, 1]);
});

test('a run with no steps says why: on another computer, not kept, or not started', async t => {
  const said = async (runs, items = [], runId = 'r') => {
    const win = await open(t, { items, runs, runId });
    return win.ui.text(win.ui.byClass('member-window-quiet')[0]);
  };
  assert.equal(await said({ r: { runId: 'r', missing: 'remote' } }), '这个项目在另一台电脑上运行角色在远程电脑上工作，它的处理过程不保存在这台电脑上。');
  const old = view('r', [], { state: 'done', missing: 'not-kept', result: { edited: 2, checks: { passed: 3, failed: 0 } }, endedAt: NOW });
  const win = await open(t, { items: [], runs: { r: old }, runId: 'r' });
  assert.ok(win.ui.text(win.ui.byClass('member-window-quiet')[0]).startsWith('这次的处理过程没有保存下来'));
  assert.equal(win.ui.text(win.ui.byClass('member-window-counts')[0]), '改了 2 个文件检查 3 项 · 全部通过', 'the counts come from the result');
  const starting = task('r', 'frontend', { state: 'starting' });
  assert.ok((await said({ r: view('r', [], { state: 'starting', missing: 'not-started' }) }, [starting])).startsWith('还没开始'));
});

// The roles' talk is private to the two roles: the owner reads it in either one's window, among its steps, never as news in the directory.
const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: null, modelVerified: false, runId: null };
const speaker = (seat, runId, seatName) => ({ kind: 'agent', role: 'role', seatId: seat, seatName, agent: 'claude', model: null, modelVerified: false, runId });
const record = (id, at, who, block, extra = {}) => ({ id: `s:room:${id}`, roomId: 't1', segmentId: 's', turnId: null, at, speaker: who, provenance: 'runtime_event',
  blocks: [block], ...extra });
const sent = (runId, seat) => record(`dispatch:${runId}`, NOW - 60_000, lead,
  { kind: 'dispatch', runId, seat, title: `Task ${runId}`, state: 'running', readOnly: false, startedAt: NOW - 60_000, endedAt: null });

test('the asker’s and the answerer’s windows both draw their talk among the steps as chat messages, two roles of one seat apart, and no unread mark lights', async t => {
  const first = step('read', 'learn'), later = step('edit', 'edit');
  const fe = speaker('frontend', 'f', '前端'), fe2 = speaker('frontend', 'f2', '前端'), be = speaker('backend', 'b', '后端');
  const room = [sent('f', 'frontend'), sent('f2', 'frontend'), sent('b', 'backend'),
    record('talk:a1', first.at + 100, fe, { kind: 'role-talk', askId: 'a1', from: fe, to: be, question: '接口叫什么？', answer: '叫 room.send', answeredAt: first.at + 200 }),
    record('talk:a2', first.at + 300, be, { kind: 'role-talk', askId: 'a2', from: be, to: fe2, question: '按钮好了吗？', answer: null })];
  const items = [task('f', 'frontend'), task('f2', 'frontend'), task('b', 'backend')];
  const runs = { f: view('f', [first, later]), b: view('b', [step('read', 'learn', { at: first.at - 500 })], { seat: 'backend' }) };

  const asker = await open(t, { items, runs, room, runId: 'f' });
  const log = asker.ui.byClass('member-window-log')[0], text = asker.ui.text(log);
  const messages = asker.ui.all(log).filter(node => classes(node).includes('room-talk-message'));
  assert.deepEqual(messages.map(node => [asker.ui.text(node.children[0].children[0]), asker.ui.text(node.children[1])]),
    [['前端（Task f）', '@后端接口叫什么？'], ['后端', '@前端（Task f）叫 room.send']], 'the asker’s window: the question and the answer, each opening with @ the other side');
  assert.ok(text.indexOf('读了 1 个文件') < text.indexOf('接口叫什么？') && text.indexOf('叫 room.send') < text.indexOf('改了 1 个文件'), `among the steps by time: ${text}`);
  assert.doesNotMatch(text, /按钮好了吗/, 'the other 前端’s talk is its own, never this one’s');
  assert.equal(asker.ui.all(log).filter(node => node.props.className === 'member-window-talk').length, 2);

  const answerer = await open(t, { items, runs, room, seat: 'backend', runId: 'b' });
  const theirs = answerer.ui.text(answerer.ui.byClass('member-window-log')[0]);
  assert.ok(theirs.indexOf('读了 1 个文件') < theirs.indexOf('@后端接口叫什么？') && theirs.indexOf('@后端接口叫什么？') < theirs.indexOf('@前端（Task f）叫 room.send')
    && theirs.indexOf('叫 room.send') < theirs.indexOf('@前端（Task f2）按钮好了吗？'), `the answerer’s window holds the same pair, and its own question to the other 前端: ${theirs}`);
  // The directory's unread mark comes from finished calls alone (tests/agent-tab.test.cjs): it never reads the room, so private talk cannot light it.
  for (const file of ['features/agents/team-directory.ts', 'features/agents/TeamDirectory.tsx']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), /features\/room|useRunTalk|role-talk/, file);
  }
});

test('the report’s own rules take its card’s lines only, and the room’s report card leaves a table’s and a code block’s gap to the conversation’s', () => {
  const css = readCss('src/features/agents/member-window.css'), inside = css.blocks.flatMap(block => block.selectors).filter(name => name.startsWith('.member-window-report '));
  assert.ok(inside.length && inside.every(name => /^\.member-window-report > [^ ]+$/.test(name)), `none reaches into the words: ${inside}`);
  const card = readCss('src/features/room/room-report.css'), takes = /\b(?:pre|table)\b/;
  const margins = card.blocks.filter(({ properties }) => Object.keys(properties).some(key => key.startsWith('margin')));
  for (const { selector, properties } of margins.filter(block => takes.test(block.selector))) assert.deepEqual(properties, { 'margin-top': 'var(--space-3)' }, selector);
  assertRule(readCss('src/features/reading/reading.css'), '.reading-code', { margin: 'var(--space-3) 0' }, 'the gap the conversation keeps');
});

test('the window draws only with theme colours, and the directory no longer uses the undefined accent', () => {
  for (const file of ['src/features/agents/member-window.css', 'src/features/agents/team-directory.css']) {
    const css = readCss(file);
    assert.deepEqual(css.declarations.filter(({ value }) => /var\(--accent\)/.test(value)).map(({ property }) => property), [], file);
  }
  const directory = readCss('src/features/agents/team-directory.css');
  assertRule(directory, '.team-member.is-working .team-member-dot', { background: 'var(--running)' }, 'a working member’s dot is blue, as in the window and the @ list');
  assertRule(directory, '.team-member-main:focus-visible', { outline: '2px solid var(--focus-ring)' }, 'a focused card shows the focus ring');
});

// The dim around the window is see-through: its words keep their sub-pixel edges from 150% scale only over a plain box of the window's colour, under no
// round clip (seen in the window: grey as soon as one of these is missing).
test('the window clips nothing to its round corners: its words lie on a plain sheet of its colour, and what reaches the bottom has the corners itself', () => {
  const css = readCss('src/features/agents/member-window.css'), sheet = { content: "''", position: 'absolute', 'z-index': '-1', background: 'var(--bg-card)' };
  assertRule(css, '.member-window', { 'border-radius': '16px', background: 'var(--bg-card)', isolation: 'isolate', 'min-height': '0' });
  assert.equal(css.rule('.member-window').overflow, undefined);
  assertRule(css, '.member-window::before', { ...sheet, inset: '5px' }, 'the sheet stays inside the 16px corners');
  for (const part of ['.member-window-head', '.member-window-top', '.member-window-idle']) assertRule(css, part, { overflow: 'clip' });
  for (const part of ['.member-window-tasks', '.member-window-log']) {
    assertRule(css, `${part}::before`, { ...sheet, inset: '0' });
    assertRule(css, part, { 'overflow-y': 'auto', isolation: 'isolate', background: 'var(--bg-card)' });
  }
  assertRule(css, '.member-window-tasks', { 'border-bottom-left-radius': '15px' });
  assertRule(css, '.is-single .member-window-log', { 'border-bottom-left-radius': '15px' }, 'without the task column the log reaches both corners');
  assertRule(css, '.member-window-log', { 'border-bottom-right-radius': '15px' });
  assertRule(css, '.member-window-log:focus-visible', { 'outline-offset': '-2px' }, 'its focus ring stays inside the window, which would not cut it off');
  assertRule(css, '.member-window-top', { background: 'var(--bg-card)' });
  assertRule(css, '.member-window-overlay', { background: 'var(--scrim)' }, 'what lies behind still shows, dimmed');
});

// The owner saw a running task's card carry "已等 15 秒仍未确认" that belonged to another run of the same member, still starting.
test('a member card names the run its 15-second notice is about, not the run the card speaks for', async t => {
  const running = task('r', 'frontend'), starting = task('s', 'frontend', { state: 'starting', notice: 'unconfirmed', startedAt: NOW - 16_000 });
  const win = await open(t, { items: [running, starting], seat: null, panel: true });
  const card = win.ui.all().find(node => String(node.props['aria-label'] ?? '').startsWith('前端，'));
  assert.match(card.props['aria-label'], /Task r$/, 'the card speaks for the running task');
  const notices = win.ui.byClass('team-member-notice').map(node => win.ui.text(node));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].startsWith('Task s：已等 15 秒仍未确认，可能没有启动。'), notices[0]);
});

test('a run that ended without handing back reads 没交回结果 with its last words, on the card and in the window, and in words from the kept record alone', async t => {
  const steps = [step('read', 'learn')], item = task('n', 'frontend');
  const runs = { n: view('n', steps) };
  const win = await open(t, { items: [item], runs, panel: true });
  Object.assign(item, { endedAt: NOW, failure: { reason: 'no-result', exitCode: 0, detail: '我先停在这里' } });
  runs.n = view('n', steps, { state: 'failed', failure: { reason: 'no-result', detail: null }, endedAt: NOW });
  await win.redraw();
  const log = win.ui.text(win.ui.byClass('member-window-log')[0]);
  assert.ok(log.startsWith('最终汇报 · 没做完没交回结果 · 最后说：我先停在这里') && !/出错退出|代码 0/.test(log), log);
  const card = win.ui.all().find(node => String(node.props['aria-label'] ?? '').startsWith('前端，'));
  assert.match(card.props['aria-label'], /没交回结果 · 最后说：我先停在这里 · Task n/);
  const kept = await open(t, { items: [], runs, runId: 'n' });
  const record = kept.ui.text(kept.ui.byClass('member-window-log')[0]);
  assert.ok(record.startsWith('最终汇报 · 没做完没交回结果') && !record.includes('no-result'), record);
});

// The owner: a role often hangs; its card should say so in red, and a click should offer to end it, end it and carry on, or wait.
test('a stuck member has one red dot and its reason on the card and in the window head, and its card opens the stuck dialog with three actions', async t => {
  // Counted from now: on a slow computer the file is minutes old by this test.
  const stuck = { since: Date.now() - 12 * 60_000 - 5_000, reason: 'silent', runId: 's' };
  const runs = { s: view('s', [step('say', 'learn', { said: '我在等测试跑完' })]) };
  const win = await open(t, { items: [task('s', 'frontend', { stuck })], runs, seat: null, panel: true });
  const calls = [], api = globalThis.window.agentrix;
  let stop = { ok: true, value: {} }, focused = 0;
  api.stopAgent = (terminalId, callId) => { calls.push(['stop', terminalId, callId]); return Promise.resolve(stop); };
  api.room.stopAndResume = (projectId, terminalId, runId) => {
    calls.push(['resume', projectId, terminalId, runId]);
    return Promise.resolve(stop);
  };
  api.waitStuckRole = (projectId, runId) => { calls.push(['wait', projectId, runId]); return Promise.resolve({ ok: true, value: undefined }); };
  const item = () => win.ui.find(node => node.type === 'li' && String(node.props.title).startsWith('前端'));
  assert.ok(classes(item()).includes('is-stuck'));
  assert.equal(win.ui.all().filter(node => classes(node).includes('team-member-dot')).length, 4, 'one dot per card: the Orchestrator and three members');
  const line = win.ui.all(item()).find(node => classes(node).includes('team-member-preview'));
  assert.equal(win.ui.text(line), '没有动静', 'the card says the reason alone');
  assert.match(item().props.title, /\n卡在：Task s/, 'the task is in the tooltip');
  const card = () => win.ui.find(node => String(node.props['aria-label'] ?? '').startsWith('前端，'));
  assert.match(card().props['aria-label'], /卡住了，已 12 分钟没有动静，卡在：Task s/);
  // As in a window: while the modal dialog is open the card is inert, so focusing it does nothing.
  let modal = null;
  const press = async () => {
    card().props.onClick({ currentTarget: { focus: () => { if (!modal?.open) focused++; } } }); await win.redraw();
    modal = dialog()?.props.ref.current ?? null;
  };
  const dialog = () => win.ui.find(node => node.type === 'dialog');
  const button = word => win.ui.all().find(node => node.type === 'button' && win.ui.text(node) === word);
  await press();
  assert.equal(win.events.filter(event => event.type === 'agentrix:member-window').length, 0, 'a stuck card opens the dialog, not the window');
  const text = win.ui.text(dialog());
  for (const part of ['前端 卡住了', '卡在Task s', '情况没有动静', '卡了多久12 分钟', '最后说的话我在等测试跑完']) assert.ok(text.includes(part), `${part} in ${text}`);
  assert.deepEqual(['再等等', '结束这次任务', '结束并让它接着做'].map(word => !!button(word)), [true, true, true]);

  button('结束并让它接着做').props.onClick(); await win.redraw();
  assert.deepEqual(calls.splice(0), [['resume', 'p', 't1', 's']], 'main owns stopping and resuming the exact run');
  assert.deepEqual([dialog(), focused], [undefined, 1], 'the dialog closes and focus goes back to the card');
  const shutters = { Esc: () => dialog().props.onCancel({ preventDefault() {} }), 关闭: () => win.ui.find(node => node.props['aria-label'] === '关闭').props.onClick() };
  for (const [how, shut] of Object.entries(shutters)) {
    await press();
    assert.equal(modal.open, true, `${how}: the dialog opens modal`);
    const before = focused;
    shut(); await win.redraw();
    assert.deepEqual([dialog(), modal.open, focused - before], [undefined, false, 1], `${how}: the dialog closes before the card takes focus back`);
  }

  await press(); button('结束这次任务').props.onClick(); await win.redraw();
  assert.deepEqual(calls.splice(0), [['stop', 't1', 'dispatch:s']], 'ending the task only stops it');
  await press(); button('再等等').props.onClick(); await win.redraw();
  assert.deepEqual([calls.splice(0), dialog()], [[['wait', 'p', 's']], undefined], '再等等 asks main to judge it again from now');
  let release;
  stop = new Promise(resolve => { release = resolve; });
  await press(); button('结束并让它接着做').props.onClick(); await win.redraw();
  shutters.Esc(); await win.redraw();
  assert.deepEqual([!!dialog(), win.ui.find(node => node.props['aria-label'] === '关闭').props.disabled], [true, true], 'while it runs, Esc and the close button leave it open');
  release({ ok: true }); await win.redraw();
  assert.deepEqual([calls.splice(0).length, dialog()], [1, undefined], 'its answer closes it');
  stop = { ok: false, error: '停不下来' };
  await press(); button('结束并让它接着做').props.onClick(); await win.redraw();
  assert.deepEqual([calls.splice(0).map(entry => entry[0]), win.ui.text(win.ui.find(node => node.props.role === 'alert'))], [['resume'], '停不下来'],
    'a refused stop sends nothing and says why; the dialog stays');
  assert.ok(button('结束并让它接着做'), 'the member is still at its task: both ways stay open');

  // The run was ended and its work could not go on: nothing is stuck any more and nothing is left to end.
  stop = { ok: false, error: ENDED_ONLY.replace('{reason}', '角色未能启动。') };
  button('结束并让它接着做').props.onClick(); await win.redraw();
  assert.equal(win.ui.text(win.ui.find(node => node.props.role === 'alert')), '这次任务已经结束，但没有接着做：角色未能启动。');
  assert.doesNotMatch(win.ui.text(dialog()), /卡/);
  assert.deepEqual(['再等等', '结束这次任务', '结束并让它接着做'].map(word => !!button(word)), [false, false, false]);
  button('关闭').props.onClick(); await win.redraw();
  assert.equal(dialog(), undefined);

  win.windowRules.openMemberWindow({ projectId: 'p', seat: 'frontend' }); await win.redraw();
  const head = win.ui.byClass('member-window-head')[0];
  const dots = win.ui.all(head).filter(node => classes(node).includes('member-window-dot'));
  assert.deepEqual(dots.map(node => classes(node).includes('is-stuck')), [true], 'the window head has one dot, red');
  assert.equal(win.ui.text(win.ui.byClass('member-window-status')[0]), '已 12 分钟没有动静');
});

test('an SSH run that ended when the connection went away, opened from the conversation, says 已停止 with the reason, as its card and the room do', async t => {
  const failure = { reason: 'killed', exitCode: null, detail: 'SSH 连接已断开，角色已在远端结束。', stoppedBy: 'connection' };
  const items = [task('gone', 'frontend', { state: 'done', endedAt: NOW - 5_000, failure })];
  // A run of an SSH project has no steps on this computer: main answers that it is on another computer.
  const win = await open(t, { items, runs: { gone: { remote: true } }, runId: 'gone' });
  assert.equal(win.ui.text(win.ui.byClass('member-window-tag')[0]).replace(/\d+:\d+$/, ''), '已停止');
  assert.equal(win.ui.text(win.ui.byClass('member-window-reason')[0]), '已停止 · SSH 连接已断开，角色已在远端结束。');
  // A run whose process was lost with only main's words failed, in the window as in the room (electron/app/room-runs.cjs).
  const lost = await open(t, { items: [task('lost', 'frontend', { state: 'done', endedAt: NOW - 5_000,
    failure: { reason: 'killed', exitCode: null, detail: '角色进程已意外退出。' } })], runs: { lost: { remote: true } }, runId: 'lost' });
  assert.equal(lost.ui.text(lost.ui.byClass('member-window-tag')[0]).replace(/\d+:\d+$/, ''), '失败');
});

// The owner: a role whose process went away read 已停止 in the list and its reason line, yet not in its window's head.
test('a run whose process exited on its own reads 失败 in its row, reason line and window head; one someone stopped reads 已停止 in each', async t => {
  const lost = { reason: 'killed', exitCode: null, detail: '角色进程已意外退出。' }, stopped = { ...lost, detail: '负责人停止了它。', stoppedBy: 'lead' };
  for (const [failure, word] of [[lost, '失败'], [stopped, '已停止']]) {
    const win = await open(t, { items: [task('x', 'frontend', { state: 'done', endedAt: NOW - 5_000, failure })], runs: { x: { remote: true } }, runId: 'x' });
    assert.equal(win.ui.text(win.ui.byClass('member-window-tag')[0]).replace(/\d+:\d+$/, ''), word);
    assert.equal(win.ui.text(win.ui.byClass('member-window-reason')[0]), `${word} · ${failure.detail}`);
    assert.equal(win.source('features/agents/AgentCalls.tsx').failureWord(failure), word, 'the Agent tab’s rows say the same word');
  }
});

test('a member whose run waits for the owner is amber with 待批准 on its card, first in the list, and in its window head and task', async t => {
  const items = [task('w', 'designer', { awaiting: 'owner' }), task('r', 'frontend')];
  const win = await open(t, { items, runs: { w: view('w', []) }, seat: null, panel: true });
  const cards = win.ui.all().filter(node => node.type === 'li' && classes(node).includes('team-member'));
  assert.deepEqual(cards.slice(1, 3).map(node => [String(node.props.title).split('\n')[0], classes(node)[1]]), [['设计师', 'is-awaiting'], ['前端', 'is-working']]);
  assert.equal(win.ui.text(win.ui.byClass('team-member-badge')[0]), '待批准');
  win.windowRules.openMemberWindow({ projectId: 'p', seat: 'designer' }); await win.redraw();
  const head = win.ui.byClass('member-window-head')[0];
  assert.deepEqual(win.ui.all(head).filter(node => classes(node).includes('member-window-dot')).map(node => classes(node)[1]), ['is-waiting']);
  assert.equal(win.ui.text(win.ui.byClass('member-window-status')[0]), '待批准');
  assert.deepEqual(win.ui.byClass('member-window-badge').map(node => [classes(node).includes('soft-tag'), win.ui.text(node)]), [[true, '待批准']], 'the tag its card has');
  assert.deepEqual(classes(win.ui.byClass('member-window-tag')[0]).slice(1), ['is-waiting']);
  // The run's own record can say it first: a live row it reads as waiting is no longer drawn as running.
  assert.equal(win.windowRules.taskState({ terminalId: 't1', call: call([]), item: items[1] }, view('r', [], { state: 'waiting' })), 'waiting');
});

// A temporary replica (seat-rules.mjs, <seat>#2..#4) opened from the conversation: its base member's window, at its run, named with its number.
test('a temporary replica opens in its base member’s window at its own run, its head and task marked #2, and @ reaches the base seat', async t => {
  const items = [task('a', 'frontend', { startedAt: NOW - 90_000 }), task('b', 'frontend#2', { baseSeat: 'frontend', replica: 2 })];
  const win = await open(t, { items, runs: { a: view('a', []), b: view('b', [], { seat: 'frontend#2' }) }, seat: 'frontend#2', runId: 'b' });
  assert.deepEqual(win.tasks(), [['#2 · Task b', true], ['Task a', false]], 'both runs of the seat, the replica’s marked and chosen');
  assert.equal(win.ui.text(win.ui.find(node => node.props.id === 'member-window-p')), '前端 #2');
  assert.deepEqual(win.reads.at(-1), ['p', 'b']);
  win.ui.find(node => node.type === 'button' && node.props['aria-label'] === '在群聊里 @ 前端').props.onClick();
  await win.redraw();
  assert.deepEqual(win.events.filter(event => event.type === 'agentrix:room-mention').map(event => event.detail).at(-1), { projectId: 'p', action: 'add', seat: 'frontend' });
});

test('a specialty replica opened by its run seat (developer/frontend#2) finds its base member’s window, head and @', async t => {
  const items = [task('b', 'developer/frontend#2', { baseSeat: 'frontend', replica: 2 })];
  const win = await open(t, { items, runs: { b: view('b', [], { seat: 'developer/frontend#2' }) }, seat: 'developer/frontend#2', runId: 'b' });
  assert.equal(win.ui.text(win.ui.find(node => node.props.id === 'member-window-p')), '前端 #2');
  assert.ok(win.ui.find(node => node.type === 'button' && node.props['aria-label'] === '在群聊里 @ 前端'), 'its @ reaches 前端');
});

test('经过 gives up its earliest steps first and never the last one, for as many steps as it can hold', () => {
  const css = readCss('src/features/agents/member-window.css'), shrink = selector => Number(css.rule(`.member-window-route > span${selector}`)['flex-shrink']);
  assert.equal(shrink(':last-child'), 0, 'the step in progress keeps its whole width');
  assertRule(css, '.member-window-route > span', { flex: '0 1 auto', 'min-width': '0', 'text-overflow': 'ellipsis' });
  const earlier = [3, 4, 5, 6].map(place => shrink(`:nth-last-child(${place})`));
  // 1e8 apart: at 1e4 the next step's share of a ~100px shrink rounds to 1/64px in Chromium's layout unit and puts its "…" on too.
  assert.ok(earlier.every((value, index) => value >= 1e8 * (earlier[index - 1] ?? 1)), `the earlier the step, the sooner it goes: ${earlier}`);
});

// ---- the real layout, drawn by headless Chromium -----------------------------------------------------------------------------------------
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };
async function drawnPage(t, body, sheets) {
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.setContent(`<!doctype html><html data-motion="off"><head><meta charset="utf-8"></head><body>${body}</body></html>`);
  for (const sheet of ['shared/styles/themes.css', 'shared/styles/typography.css', 'shared/styles/styles.css', ...sheets]) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  return page;
}

test('drawn: tables and code in the final report and in the room’s report card stand as far from their neighbours as in a reply', browserTest, async t => {
  const table = '<table><thead><tr><th>检查</th></tr></thead><tbody><tr><td>登录页</td></tr></tbody></table>';
  const code = '<div class="reading-code"><div class="reading-code-bar"><span>js</span></div><pre><code>run();</code></pre></div>';
  const blocks = ['<p>先说结论。</p>', table, table, '<p>其余没有变化。</p>', code, code, '<ul><li>一条</li></ul>', table], laid = html => `<div class="reading-markdown">${html}</div>`;
  const parts = `<div class="room-report-body"><div class="room-report-lead">${laid(blocks[0])}</div><div class="room-report-points">${laid(blocks.slice(1).join(''))}</div></div>`;
  const page = await drawnPage(t, `<div class="focus-mode"><div class="reading-view"><div class="reading-scroll"><div id="reply" class="reading-assistant">${laid(blocks.join(''))}</div>
    <div id="card" class="room-report">${parts}</div></div></div></div>
    <div class="member-window" style="position:absolute;top:0"><section class="member-window-report"><h3>最终汇报</h3>
    <div id="report" class="member-window-report-text conversation-feed" data-agent="claude">${parts}</div></section></div>`,
  ['features/reading/reading.css', 'features/reading/reading-flow.css', 'features/agents/member-window.css', 'features/room/room-report.css']);
  const drawn = await page.evaluate(() => Object.fromEntries(['reply', 'report', 'card'].map(id => {
    const nodes = [...document.querySelectorAll(`#${id} .reading-markdown > *`)], boxes = nodes.map(node => node.getBoundingClientRect());
    const { fontSize, lineHeight } = getComputedStyle(nodes[0].parentElement);
    return [id, { gaps: boxes.slice(1).map((box, at) => Math.round(box.top - boxes[at].bottom)), type: [fontSize, lineHeight],
      code: document.querySelector(`#${id} .reading-code`).getBoundingClientRect().height }];
  })));
  assert.deepEqual(drawn.reply.gaps, [12, 12, 12, 12, 12, 12, 12]);
  for (const id of ['report', 'card']) assert.deepEqual([drawn[id].gaps, drawn[id].code], [drawn.reply.gaps, drawn.reply.code], `${id}: drawn as the reply is`);
});

test('drawn: at any width 经过 stays one line with the step in progress whole, the steps before it going from the front', browserTest, async t => {
  const steps = ['跑检查（第 2 次）', '改文件（第 3 次）', '跑检查（第 3 次）', '改文件（第 4 次）', '跑检查（第 4 次）'];
  const route = `<p class="member-window-route">经过 … › ${steps.map((word, index) => `<span>${index ? ' › ' : ''}${word}</span>`).join('')}<span> › <b>改文件（第 5 次）</b></span></p>`;
  const page = await drawnPage(t, route, ['features/agents/member-window.css']);
  // Exact widths, not the whole pixels of scrollWidth/clientWidth: a step cut by 1/64px already shows "…", and whole pixels hide it unless they round apart.
  const drawn = await page.evaluate(() => {
    const line = document.querySelector('p'), spans = [...line.children], widths = () => spans.map(span => span.getBoundingClientRect().width), out = [];
    line.style.width = 'max-content';
    const natural = widths(), least = spans.map(span => parseFloat(getComputedStyle(span).minWidth));
    for (let width = 900; width >= 240; width -= 7) {
      line.style.width = `${width}px`;
      out.push({ width, height: line.clientHeight, widths: widths(), seen: spans.at(-1).getBoundingClientRect().right <= line.getBoundingClientRect().right + 1 });
    }
    return { natural, least, out };
  });
  const { natural, least } = drawn, cutOf = widths => widths.map((width, index) => width < natural[index] - 1 / 128);
  for (const { width, height, widths, seen } of drawn.out) {
    const cut = cutOf(widths), down = widths.map((size, index) => size <= least[index] + 1 / 128), shown = `widths ${widths} of ${natural}`;
    assert.deepEqual([height, cut.at(-1), seen, widths[0] >= least[0]], [16, false, true, true], `${width}px: one line, the last step whole, the first keeps its … (${shown})`);
    const first = cut.indexOf(false);
    assert.ok(cut.slice(first).every(value => !value), `${width}px: no later step is cut while an earlier one is whole (${shown})`);
    assert.ok(down.slice(0, Math.max(0, first - 1)).every(Boolean), `${width}px: only one step is partly cut, those before it down to their least (${shown})`);
  }
  assert.ok(cutOf(drawn.out[0].widths).every(value => !value) && cutOf(drawn.out.at(-1).widths)[3], 'the widths cover everything shown and most steps left out');
});

test('配置它的模型 in a member’s menu asks for the team settings with that member', async t => {
  const win = await open(t, { items: [], seat: null, panel: true });
  const card = win.ui.byClass('team-member').find(node => win.ui.text(node).includes('前端'));
  card.props.onContextMenu({ preventDefault() {}, clientX: 1, clientY: 1, currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }), querySelector: () => null } });
  await win.redraw();
  win.ui.find(node => node.props.role === 'menuitem' && win.ui.text(node).includes('配置它的模型')).props.onClick();
  assert.deepEqual(win.events.at(-1).detail, { projectId: 'p', terminalId: 't1', seat: 'frontend' });
});

test('the member window whose code came in while idle is mounted itself, not through the lazy stand-in React holds back', async t => {
  const ui = renderer(), env = environment(t), idle = Object.getOwnPropertyDescriptor(globalThis, 'requestIdleCallback'), stop = globalThis.cancelIdleCallback;
  globalThis.requestIdleCallback = run => { run(); return 1; }; globalThis.cancelIdleCallback = () => {};
  env.disposers.push(() => { ui.dispose(); globalThis.cancelIdleCallback = stop;
    if (idle) Object.defineProperty(globalThis, 'requestIdleCallback', idle); else delete globalThis.requestIdleCallback; });
  ui.hooks.lazy = () => () => { throw new Error('the lazy stand-in was mounted'); };
  env.window.agentrix = { routingSeats: () => Promise.resolve(TEAM), onRouting: () => () => {}, onRunSteps: () => () => {},
    runView: (_projectId, id) => Promise.resolve(view(id, [step('read', 'learn')])), room: { onEntries: () => () => {}, entries: () => Promise.resolve({ ok: true, value: [] }) } };
  const source = memberSource(ui.hooks);
  source('shared/i18n.ts').applyLanguage('zh');
  const { OverviewMemberWindow } = source('features/agents/AgentSidebar.tsx'), { openMemberWindow } = source('features/agents/member-window.ts');
  ui.mount(() => React.createElement(OverviewMemberWindow, { projects: [project([task('a', 'frontend')])] }));
  await ui.settle();
  openMemberWindow({ projectId: 'p', seat: 'frontend', trigger: { focus() {}, isConnected: true } });
  ui.draw();
  assert.ok(ui.find(node => node.props.role === 'dialog'), 'open in the same draw');
});

test('a run handed back with a step open shows its report as any handback, tagged in the waiting colour; a refused one keeps its reason', async t => {
  const ended = { endedAt: NOW, report: '都做完了。' };
  const runs = { open: view('open', [], { ...ended, state: 'done', openStep: true }),
    refused: view('refused', [], { ...ended, state: 'failed', failure: { reason: 'permission', detail: null } }) };
  const handed = await open(t, { items: [], runs, runId: 'open' }), tag = handed.ui.byClass('member-window-tag')[0];
  assert.match(tag.props.className, /is-waiting/); assert.match(handed.ui.text(tag), /^已交回，有一步等确认/);
  const report = handed.ui.text(handed.ui.byClass('member-window-report')[0]);
  assert.match(report, /^最终汇报都做完了。/); assert.equal(handed.ui.byClass('member-window-reason').length, 0);
  const refused = await open(t, { items: [], runs, runId: 'refused' });
  assert.match(refused.ui.byClass('member-window-tag')[0].props.className, /is-failed/);
  assert.match(refused.ui.text(refused.ui.byClass('member-window-report')[0]), /^最终汇报 · 没做完未完成：操作被拒绝/);
});

test('with two positions a member’s head speaks of the lead that sent its run: the Researcher’s own, or the manager', async t => {
  const away = TEAM.roles.map(item => item.id === 'frontend' ? { ...item, presence: { state: 'offline', reason: 'no_lead' } } : item);
  const win = await open(t, { items: [], runs: { a: view('a', [], { state: 'failed', failure: { reason: 'restart-interrupted', detail: null }, endedAt: NOW }) }, seat: null });
  win.state.project = { ...project([]), kind: 'local', positions: { researcher: 'r', manager: 't1' } };
  const terminals = win.state.project.terminals, pane = { ...terminals[0], id: 'r' };
  globalThis.window.agentrix.routingSeats = () => Promise.resolve({ ...TEAM, roles: away });
  const head = async (lead, cliActive = false) => {
    win.state.project = { ...win.state.project, terminals: [{ ...pane, cliActive }, ...terminals] };
    win.windowRules.openMemberWindow({ projectId: 'p', seat: 'frontend', runId: 'a', lead }); await win.redraw();
    return win.ui.text(win.ui.byClass('member-window-head')[0]);
  };
  assert.match(await head('researcher'), /离线 · 研究员没在运行/);
  assert.match(await head('manager'), /离线 · 工程经理没在运行/);
  assert.match(await head(undefined), /离线 · 工程经理没在运行/);
  assert.match(await head('researcher', true), /待命/, 'its own lead runs: the manager’s pane says nothing of it');
});

test('the head of a failed member says 失败 in red, as the task under it does: while main lists the run, and once it is over', async t => {
  const failure = { reason: 'error', exitCode: 1 };
  for (const end of [{ endedAt: NOW - 5_000, failure }, { state: 'done', endedAt: NOW - 5_000, failure }]) {
    const items = [task('x', 'frontend', end)], win = await open(t, { items, runs: { x: { remote: true } }, seat: null });
    win.windowRules.openMemberWindow({ projectId: 'p', seat: 'frontend', last: { terminalId: 't1', number: 1, call: call(items), item: items[0] } }); await win.redraw();
    const head = win.ui.byClass('member-window-head')[0];
    assert.equal(win.ui.text(win.ui.byClass('member-window-status')[0]), '失败');
    assert.deepEqual(win.ui.all(head).filter(node => classes(node).includes('member-window-dot')).map(node => classes(node)[1]), ['is-stuck']);
  }
});
