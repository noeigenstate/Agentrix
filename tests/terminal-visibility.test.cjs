const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { visibleTerminals } = require('../src/features/terminal/terminal-visibility.ts');
const { fitTerminal } = require('../src/features/terminal/terminal-fit.ts');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const terminal = (id, overrides = {}) => ({ id, title: id, sessionId: `session-${id}`, status: 'shell', cliActive: false, agent: null, ...overrides });
const translate = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);

function loadUI(name, overrides = {}) {
  const filename = path.join(__dirname, '../src/features', name);
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  mod.require = name => {
    const key = name.startsWith('.') ? path.basename(name) : name;
    if (Object.hasOwn(overrides, key)) return overrides[key];
    if (name.endsWith('.css')) return {};
    if (key === '@phosphor-icons/react') return new Proxy({}, { get: () => () => React.createElement('svg') });
    if (key === 'i18n') return { t: translate };
    if (key === 'time') return { relativeTime: () => '' };
    if (key === 'Select') return { Select: () => null };
    if (key === 'native-words.ts') return { reasonWords: reason => reason };
    if (key === 'active-terminal') return { useActiveTerminal: () => null, setActiveTerminal() {} };
    if (key === 'NativeSessionView') return { NativeSessionView: () => null };
    if (key === 'NativePathNote') return { NativePathNote: () => null };
    if (key === 'NativeToast') return { NativeToast: ({ text }) => React.createElement('span', { role: 'status' }, text) };
    if (key === 'native-store.ts') return { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeShown: () => false, ensureNativeSession() {} };
    if (key === 'VoiceButton') return { VoiceButton: () => null };
    if (key === 'useProjectReorder') return { useReorder: () => ({}) };
    if (key === 'HeldWork') return { HeldWork: () => null };
    if (key === 'TerminalPane') return { TerminalPane: ({ id }) => React.createElement('div', { 'data-pane': id }) };
    return original(name);
  };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return mod.exports;
}

test('cards use live agent detection, including typed commands and startup, rather than shell or saved agent metadata', () => {
  const shells = ['powershell', 'bash', 'zsh', 'cmd'].map(shell => terminal(shell, { shell, agent: 'codex', task: 'codex', nativeMode: 'codex-native' }));
  assert.deepEqual(visibleTerminals(shells, false), []);
  const typed = terminal('typed', { shell: 'powershell' });
  assert.deepEqual(visibleTerminals([typed], false), [], 'typing a command alone has no effect');
  typed.cliActive = true; typed.agent = 'codex';
  assert.deepEqual(visibleTerminals([typed], false), [typed], 'the existing agent-started detection makes it visible');
  typed.cliActive = false;
  assert.deepEqual(visibleTerminals([typed], false), [], 'the shell-prompt/agent-exited state hides it again');
  const claude = terminal('claude', { cliActive: true, agent: 'claude' });
  const starting = terminal('starting', { agentStarting: true });
  assert.deepEqual(visibleTerminals([...shells, claude, starting, terminal('stale', { sessionId: null, cliActive: true })], false), [claude, starting]);
  assert.equal(visibleTerminals(shells, true), shells, 'expanded projects retain their complete list and order');
});

test('a single visible agent fills the card while hidden shell panes remain rendered, and expansion restores splits', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', { LeadStart: { LeadStart: () => React.createElement('div', { className: 'lead-start' }) } });
  const props = { project: { id: 'p', name: 'Project', terminals: [terminal('shell'), terminal('codex', { cliActive: true })] }, activeId: 'shell', fontSize: 14, setActiveId() {}, onExpand() {} };
  const card = renderToStaticMarkup(React.createElement(ProjectTerminals, { ...props, focused: false }));
  assert.match(card, /data-terminal-slot="shell" style="display:none"/);
  assert.match(card, /data-pane="shell"/);
  assert.match(card, /is-active-terminal[^>]*data-terminal-id="codex"/);
  assert.doesNotMatch(card, /has-splits|lead-start|terminal-split-tools/);
  const expanded = renderToStaticMarkup(React.createElement(ProjectTerminals, { ...props, focused: true }));
  assert.match(expanded, /has-splits/); assert.doesNotMatch(expanded, /display:none/);
  assert.match(expanded, /is-active-terminal[^>]*data-terminal-id="shell"/);
  props.project.terminals.push(terminal('claude', { cliActive: true, agent: 'claude' }));
  assert.match(renderToStaticMarkup(React.createElement(ProjectTerminals, props)), /has-splits/);
});

test('the first-role notice appears only in the conversation that dispatched the role', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', { LeadStart: { LeadStart: () => null } });
  const props = { project: { id: 'p', name: 'Project', terminals: [terminal('shell'), terminal('codex', { cliActive: true })] },
    focused: true, activeId: 'shell', roleNotice: { projectId: 'p', terminalId: 'codex', message: 'Role permissions changed', dismiss() {} },
    fontSize: 14, setActiveId() {}, onExpand() {} };
  const html = renderToStaticMarkup(React.createElement(ProjectTerminals, props));
  const splits = Array.from(html.matchAll(/data-terminal-id="([^"]+)"[^>]*>([\s\S]*?)<\/section>/g));
  assert.deepEqual(splits.map(([, id, contents]) => [id, contents.includes('Role permissions changed')]), [['shell', false], ['codex', true]]);
  const render = overrides => renderToStaticMarkup(React.createElement(ProjectTerminals, { ...props, ...overrides }));
  assert.doesNotMatch(render({ visible: false }), /Role permissions changed/);
  assert.doesNotMatch(render({ focused: false, roleNotice: { ...props.roleNotice, terminalId: 'shell' } }), /Role permissions changed/);
  assert.match(render({ focused: false }), /Role permissions changed/);
});

test('the notice acknowledges once when the toast enters the visible window', t => {
  const node = {}, events = new EventTarget();
  const document = Object.assign(events, { visibilityState: 'hidden' });
  let intersection, cleanup, acknowledged = 0;
  class Observer {
    constructor(callback) { intersection = ratio => callback([{ intersectionRatio: ratio }]); }
    observe(target) { assert.equal(target, node); }
    disconnect() { intersection = undefined; }
  }
  const globals = { document, IntersectionObserver: Observer };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else delete globalThis[name]; });
    globalThis[name] = value;
  }
  const { NativeToast } = loadUI('native-session/NativeToast.tsx', { IconButton: { IconButton: () => null },
    react: { useRef: () => ({ current: node }), useEffect: run => { cleanup = run(); } } });
  NativeToast({ text: 'Role permissions changed', onShown: () => { acknowledged++; } });
  intersection(1);
  assert.equal(acknowledged, 0, 'a hidden window cannot acknowledge');
  intersection(0);
  document.visibilityState = 'visible';
  events.dispatchEvent(new Event('visibilitychange'));
  assert.equal(acknowledged, 0, 'an offscreen toast cannot acknowledge');
  intersection(1);
  intersection(1);
  assert.equal(acknowledged, 1);
  cleanup();
  assert.equal(intersection, undefined);
});

// The stand-in for the pane that starts the orchestrator says what it was given.
const leadStart = props => React.createElement('div', { className: 'lead-start', 'data-kind': props.kind, 'data-terminal': props.terminalId,
  'data-armed': String(props.armed) }, props.runningCount > 0 && `${props.runningCount} 个终端运行中 · 点击展开`);

test('a shell-only card offers the lead start and live count without unmounting its pane', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', { LeadStart: { LeadStart: leadStart } });
  const card = renderToStaticMarkup(React.createElement(ProjectTerminals, { project: { id: 'p', terminals: [terminal('shell'), terminal('exited', { status: 'exited' })] }, focused: false, activeId: 'shell', setActiveId() {} }));
  assert.match(card, /data-pane="shell"/); assert.match(card, /1 个终端运行中 · 点击展开/);
  assert.doesNotMatch(card, /is-active-terminal/);
});

test('a small card starts no CLI by itself; an expanded project starts only the split in use, the others at the owner’s touch', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', { LeadStart: { LeadStart: leadStart } });
  for (const count of [1, 2]) {
    const terminals = Array.from({ length: count }, (_, index) => terminal(`empty-${index}`, { sessionId: null, status: 'stopped' }));
    const props = { project: { id: 'p', terminals }, activeId: null, setActiveId() {} };
    const card = renderToStaticMarkup(React.createElement(ProjectTerminals, { ...props, focused: false }));
    assert.deepEqual([...card.matchAll(/class="lead-start"[^>]*data-terminal="([^"]+)" data-armed="(\w+)"/g)].map(match => match.slice(1)), [['empty-0', 'false']]);
    assert.doesNotMatch(card, /data-terminal-slot/, 'session-less grid slots mount nothing hidden');
    const expanded = renderToStaticMarkup(React.createElement(ProjectTerminals, { ...props, focused: true }));
    assert.deepEqual([...expanded.matchAll(/class="lead-start"[^>]*data-terminal="([^"]+)" data-armed="(\w+)"/g)].map(match => match.slice(1)),
      terminals.map((item, index) => [item.id, String(index === 0)]));
    const hidden = renderToStaticMarkup(React.createElement(ProjectTerminals, { ...props, focused: true, visible: false }));
    assert.doesNotMatch(hidden, /data-armed="true"/, 'a hidden project starts nothing');
  }
});

test('grid visibility preserves the expanded selection and a new terminal from the lead start keeps its requested terminal through delayed expansion', async t => {
  const effects = [], terminals = [terminal('first'), terminal('chosen'), terminal('agent', { cliActive: true })];
  let activeId = 'chosen', expanded = false, expand, picked;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { agentrix: { addTerminal: async () => ({ ok: true, value: 'chosen' }) } };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    react: { useRef: current => ({ current }), useMemo: make => make(), useState: initial => [initial, () => {}], useEffect: effect => effects.push(effect) },
    LeadStart: { LeadStart: () => null },
  });
  const render = focused => {
    const tree = ProjectTerminals({ project: { id: 'p', terminals }, focused, activeId, setActiveId: id => { activeId = id; picked?.(); }, onExpand: () => { expand = () => { expanded = true; }; },
      onAction: async promise => (await promise).value });
    effects.splice(0).forEach(effect => effect());
    return elements(tree);
  };
  const card = render(false);
  assert.equal(activeId, 'chosen', 'the filtered card selection must not overwrite the remembered expanded selection');
  assert.ok(card.find(node => node.props?.['data-terminal-id'] === 'agent').props.className.includes('is-active-terminal'));
  assert.ok(!card.find(node => node.props?.['data-terminal-id'] === 'chosen').props.className.includes('is-active-terminal'));
  assert.equal(render(true).find(node => node.props?.id === 'chosen').props.focused, true);
  terminals[1].sessionId = null; terminals[2].cliActive = false; activeId = 'first';
  const start = render(false).find(node => node.props?.terminalId === 'chosen');
  assert.deepEqual([start.props.armed, start.props.projectId], [false, 'p'], 'a small card’s start waits for the owner');
  terminals[1].sessionId = 'session-chosen';
  // The added terminal is picked once main answers: wait for that pick, not for a turn of the event loop.
  await new Promise(resolve => { picked = resolve; start.props.onNewTerminal(); });
  assert.equal(expanded, false);
  render(false);
  assert.equal(activeId, 'chosen', 'an intervening grid render must not clear the requested terminal');
  expand();
  assert.equal(render(expanded).find(node => node.props?.id === 'chosen').props.focused, true);
});

test('hidden and zero-sized terminals never resize; showing them again fits the same instance', t => {
  const original = globalThis.getComputedStyle;
  t.after(() => { if (original) globalThis.getComputedStyle = original; else delete globalThis.getComputedStyle; });
  globalThis.getComputedStyle = element => ({ getPropertyValue: name => element === parent ? ({ width: '400px', height: '200px' }[name] ?? '0px') : '0px' });
  let clears = 0;
  const sizes = [], parent = { clientWidth: 0, clientHeight: 0 };
  const instance = { element: { parentElement: parent }, options: { scrollback: 0 }, cols: 80, rows: 24,
    _core: { _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } }, clear: () => clears++ } },
    resize: (cols, rows) => sizes.push([cols, rows]) };
  fitTerminal(instance);
  parent.clientWidth = 400; fitTerminal(instance);
  parent.clientWidth = 0; parent.clientHeight = 200; fitTerminal(instance);
  assert.deepEqual(sizes, []); assert.equal(clears, 0);
  parent.clientWidth = 400; parent.clientHeight = 200; fitTerminal(instance);
  assert.deepEqual(sizes, [[40, 10]]); assert.equal(clears, 1);
});

test('a fitted size stays within what main takes: 2 to 500 columns and 2 to 250 rows', t => {
  const room = {}, parent = { clientWidth: 400, clientHeight: 400 }, sizes = [];
  stubGlobals(t, { getComputedStyle: element => ({ getPropertyValue: name => element === parent && room[name] || '0px' }) });
  const instance = { element: { parentElement: parent }, options: {}, resize: (...size) => sizes.push(size),
    _core: { _renderService: { dimensions: { css: { cell: { width: 6, height: 15 } } }, clear() {} } } };
  for (const [width, height] of [['3020px', '465px'], ['266px', '25px'], ['21px', '4000px']]) { Object.assign(room, { width, height }); fitTerminal(instance); }
  assert.deepEqual(sizes, [[500, 31], [42, 2], [2, 250]]);
});

function elements(node) {
  if (!node || typeof node !== 'object') return [];
  // A card's body is the function child of the component that holds its draft handoff.
  if (typeof node.props?.children === 'function') return [node, ...elements(node.props.children({}))];
  return [node, ...React.Children.toArray(node.props?.children).flatMap(elements)];
}

test('an expanded project’s later split starts in its own terminal despite an earlier exited terminal', () => {
  const terminals = [terminal('first', { status: 'exited' }), terminal('chosen', { sessionId: null, status: 'stopped' })];
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    react: { useRef: current => ({ current }), useMemo: make => make(), useState: initial => [initial, () => {}], useEffect() {} }, LeadStart: { LeadStart: leadStart },
  });
  const expanded = ProjectTerminals({ project: { id: 'p', terminals }, focused: true, activeId: 'chosen', setActiveId() {}, onAction: async promise => (await promise).value, onExpand: () => assert.fail('the project is already expanded') });
  const start = elements(expanded).find(node => node.type === leadStart);
  assert.deepEqual([start.props.terminalId, start.props.armed], ['chosen', true]);
});

test('a terminal the owner opened never starts the orchestrator: with no shell yet, the selected pane of an expanded project only offers to open it', async () => {
  const calls = [], previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { agentrix: { startTerminal: async id => { calls.push(['terminal', id]); return { ok: true, value: null }; } } };
  try {
    const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
      react: { useRef: current => ({ current }), useMemo: make => make(), useState: initial => [initial, () => {}], useEffect() {} }, LeadStart: { LeadStart: leadStart },
    });
    const own = terminal('own', { sessionId: null, status: 'stopped', ownerShell: true }), empty = terminal('empty', { sessionId: null, status: 'stopped' });
    const props = { project: { id: 'p', terminals: [own, empty] }, activeId: 'own', setActiveId() {}, onAction: async promise => (await promise).value };
    const expanded = ProjectTerminals({ ...props, focused: true });
    const starts = elements(expanded).filter(node => node.type === leadStart);
    assert.deepEqual(starts.map(node => [node.props.terminalId, node.props.armed]), [['empty', false]], 'only the other pane has a start, and it is not in use');
    const open = elements(expanded).find(node => node.type === 'button' && React.Children.toArray(node.props.children).includes('打开终端'));
    await open.props.onClick();
    assert.deepEqual(calls, [['terminal', 'own']]);
    const card = elements(ProjectTerminals({ ...props, focused: false })).filter(node => node.type === leadStart);
    assert.deepEqual(card.map(node => [node.props.terminalId, node.props.split]), [['empty', true]], 'a small card’s start skips the owner’s terminal');
    const onlyOwn = elements(ProjectTerminals({ ...props, project: { id: 'p', terminals: [own] }, focused: false })).filter(node => node.type === leadStart);
    assert.deepEqual(onlyOwn.map(node => [node.props.terminalId, node.props.split]), [['own', true]], 'with only the owner’s terminal it opens a split of its own');
  } finally { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
});

test('SSH empty cards mount the lead start told they are SSH, in place of the old start block', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    LeadStart: { LeadStart: leadStart },
  });
  for (const count of [1, 2]) for (const focused of [false, true]) {
    const terminals = Array.from({ length: count }, (_, index) => terminal(`empty-${index}`, { sessionId: null, status: 'stopped' }));
    const markup = renderToStaticMarkup(React.createElement(ProjectTerminals, { project: { id: 'p', kind: 'ssh', terminals }, focused, activeId: null, setActiveId() {} }));
    assert.equal((markup.match(/class="lead-start" data-kind="ssh"/g) ?? []).length, focused ? count : 1, 'one on a small card, one per terminal on an expanded one');
    assert.doesNotMatch(markup, /terminal-empty|项目已就位|启动终端|个终端运行中/);
  }
});

test('SSH shell-only cards retain hidden panes and expand through their running count', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    react: { useRef: current => ({ current }), useMemo: make => make(), useState: initial => [initial, () => {}], useEffect() {} },
    LeadStart: { LeadStart: leadStart },
  });
  for (const count of [1, 2]) {
    const calls = [], shells = Array.from({ length: count }, (_, index) => terminal(`shell-${index}`));
    const terminals = [terminal('empty', { sessionId: null, status: 'stopped' }), ...shells, terminal('exited', { status: 'exited' })];
    const props = { project: { id: 'p', kind: 'ssh', terminals }, activeId: 'shell-0', setActiveId: id => calls.push(['active', id]), onExpand: () => calls.push('expand') };
    const tree = ProjectTerminals({ ...props, focused: false }), markup = renderToStaticMarkup(tree);
    assert.match(markup, /class="lead-start" data-kind="ssh" data-terminal="empty" data-armed="false">/); assert.doesNotMatch(markup, /is-active-terminal/);
    for (const item of [...shells, terminals.at(-1)]) {
      assert.ok(markup.includes(`data-terminal-slot="${item.id}" style="display:none"`));
      assert.ok(markup.includes(`data-pane="${item.id}"`), 'plain PTY panes stay mounted while hidden');
    }
    assert.match(markup, new RegExp(`${count} 个终端运行中 · 点击展开`));
    elements(tree).find(node => node.type === leadStart).props.onExpand();
    assert.deepEqual(calls, ['expand'], 'only the explicit count action expands, preserving selection');
    const expanded = renderToStaticMarkup(ProjectTerminals({ ...props, focused: true }));
    assert.doesNotMatch(expanded, /display:none|个终端运行中/);
    assert.match(expanded, /class="lead-start" data-kind="ssh" data-terminal="empty" data-armed="false">/, 'an expanded session-less SSH split not in use waits for the owner');
    for (const item of shells) assert.ok(expanded.includes(`data-pane="${item.id}"`));
  }
});

test('an SSH lead start is told its project and terminal; only a new terminal asked for from a small card expands it', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { agentrix: { addTerminal: async () => ({ ok: true, value: 'added' }) } };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    react: { useRef: current => ({ current }), useMemo: make => make(), useState: initial => [initial, () => {}], useEffect() {} },
    LeadStart: { LeadStart: leadStart },
  });
  for (const focused of [false, true]) {
    const calls = [], terminals = ['first', 'chosen'].map(id => terminal(id, { sessionId: null, status: 'stopped' }));
    let picked;
    const setActiveId = id => { calls.push(['active', id]); picked?.(); };
    const tree = ProjectTerminals({ project: { id: 'p', kind: 'ssh', terminals }, focused, activeId: 'chosen', setActiveId,
      onExpand: () => calls.push('expand'), onAction: async promise => (await promise).value });
    renderToStaticMarkup(tree);
    const start = elements(tree).filter(node => node.type === leadStart).at(-1), id = focused ? 'chosen' : 'first';
    assert.deepEqual([start.props.kind, start.props.terminalId, start.props.projectId, start.props.armed], ['ssh', id, 'p', focused]);
    assert.deepEqual(calls, [], 'typing, selecting and copying in a small card never expand it');
    await new Promise(resolve => { picked = resolve; start.props.onNewTerminal(); });
    assert.deepEqual(calls, [['active', 'added'], ...(!focused ? ['expand'] : [])], 'a new terminal of the owner’s does');
  }
});

test('a user-typed SSH agent becomes visible while plain PTY panes stay mounted', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    LeadStart: { LeadStart: leadStart },
  });
  for (const agent of ['claude', 'codex']) {
    const shell = terminal('shell'), typed = terminal('typed');
    const props = { project: { id: 'p', kind: 'ssh', terminals: [shell, typed] }, focused: false, activeId: 'shell', setActiveId() {} };
    const render = () => renderToStaticMarkup(React.createElement(ProjectTerminals, props));
    assert.match(render(), /data-terminal-slot="typed" style="display:none"/);
    Object.assign(typed, { cliActive: true, agent, status: 'codex' });
    const active = render();
    assert.match(active, /is-active-terminal[^>]*data-terminal-id="typed"/);
    assert.match(active, /data-terminal-slot="typed"><section/);
    assert.match(active, /data-terminal-slot="shell" style="display:none"/);
    assert.match(active, /data-pane="shell"/); assert.match(active, /data-pane="typed"/);
    assert.doesNotMatch(active, /terminal-empty|lead-start|has-splits/);
    Object.assign(typed, { cliActive: false, status: 'shell' });
    const exited = render();
    assert.match(exited, /data-terminal-slot="typed" style="display:none"/);
    assert.match(exited, /2 个终端运行中 · 点击展开/);
  }
});

test('the card menu restarts the whole project, and voice targets the visible agent even when the stored active terminal is a shell', t => {
  const previous = globalThis.window, calls = [];
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  globalThis.window = { agentrix: { restartProject: async id => { calls.push(['restart', id]); return { ok: true }; } } };
  let stateIndex = 0;
  const { ProjectPanel } = loadUI('workspace/ProjectPanel.tsx', {
    react: { useState: initial => [[true, false, 0][stateIndex++ % 3] ?? initial, () => {}], useRef: current => ({ current }), useEffect() {}, memo: card => card },
    'active-terminal': { useActiveTerminal: () => 'shell', setActiveTerminal() {} },
    ProjectTerminals: { ProjectTerminals: () => null }, 'native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeTells: () => false }, ActivityPane: { ActivityPane: () => null }, SubagentChip: { SubagentChip: () => null }, BackgroundBadge: { BackgroundBadge: () => null }, ProjectImageDialog: { ProjectImageDialog: () => null },
    IconButton: { IconButton: () => null }, shortcuts: { shortcut: () => '' },
    'voice-input': { useVoice: () => ({ recording: null }), toggleDictation: (id, session) => calls.push(['voice', id, session]) },
  });
  const card = (terminals, kind = 'local') => ProjectPanel({ focused: false, onAction: async promise => (await promise).value,
    project: { id: 'p', name: 'Project', kind, status: 'codex', cliActive: true, codexActivity: 'working', lastCompletedAt: null, terminals } });
  const menuItem = (tree, text) => elements(tree).find(node => node.props?.role === 'menuitem' && React.Children.toArray(node.props.children).includes(text));
  const tree = card([terminal('shell'), terminal('agent', { cliActive: true })]);
  assert.ok(!elements(tree).some(node => node.props?.label === '切换到终端' || node.props?.label === '阅读视图：按文档排版显示对话'), 'the card header has no mode toggle');
  assert.equal(menuItem(tree, '重启当前终端'), undefined, 'the menu restarts the project, not one terminal');
  menuItem(tree, '重启当前项目').props.onClick(); menuItem(tree, '语音输入').props.onClick();
  menuItem(card([terminal('shell')], 'ssh'), '重新连接 SSH').props.onClick();
  assert.deepEqual(calls, [['restart', 'p'], ['voice', 'agent', 'session-agent'], ['restart', 'p']]);
  const lead = terminal('lead', { sessionId: null, status: 'stopped' });
  assert.equal(menuItem(card([lead]), '重启当前项目'), undefined, 'nothing to restart: no pane has started');
  calls.length = 0;
  menuItem(card([lead, terminal('agy', { sessionId: null, status: 'codex', nativeMode: 'agy-acp' })]), '重启当前项目').props.onClick();
  assert.deepEqual(calls, [['restart', 'p']], 'an Antigravity conversation restarts with its project');
});

test('a pane main left without a session is the conversation with main’s reason, and main’s word on its session goes to the store', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window'), ensured = [];
  globalThis.window = { agentrix: {} };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    react: { useRef: current => ({ current }), useMemo: make => make(), useState: initial => [initial, () => {}], useEffect: effect => effect() }, LeadStart: { LeadStart: leadStart },
    'native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeShown: () => false, ensureNativeSession: (...args) => ensured.push(args) },
  });
  const failed = terminal('failed', { sessionId: null, status: 'stopped', error: '对话打不开。' });
  const live = terminal('live', { sessionId: null, status: 'codex', nativeRuntimeSessionId: 'rs1', error: null });
  const props = { project: { id: 'p', name: 'Project', terminals: [failed, live] }, activeId: 'failed', setActiveId() {}, onAction: async promise => (await promise).value };
  const starts = focused => elements(ProjectTerminals({ ...props, focused })).filter(node => node.type === leadStart);
  assert.deepEqual(starts(true).map(node => [node.props.terminalId, node.props.error]), [['failed', '对话打不开。'], ['live', null]]);
  assert.deepEqual(ensured.splice(0), [['failed', null], ['live', 'rs1']]);
  assert.deepEqual(starts(false).map(node => [node.props.terminalId, node.props.error]), [['failed', '对话打不开。']], 'a small card’s start says it too');
});

test('the card’s error bar leaves out the reason a session-less pane’s conversation already says, and says any other', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { agentrix: {} };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
  const { ProjectPanel } = loadUI('workspace/ProjectPanel.tsx', {
    react: { useState: initial => [initial, () => {}], useRef: current => ({ current }), useEffect() {}, memo: card => card, useSyncExternalStore: (_follow, read) => read() },
    ProjectTerminals: { ProjectTerminals: () => null }, 'native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeTells: () => false, nativeShown: () => false }, ActivityPane: { ActivityPane: () => null },
    SubagentChip: { SubagentChip: () => null }, ProjectImageDialog: { ProjectImageDialog: () => null },
    IconButton: { IconButton: () => null }, shortcuts: { shortcut: () => '' }, 'voice-input': { useVoice: () => ({ recording: null }), toggleDictation() {} },
  });
  const bar = (error, pane) => renderToStaticMarkup(ProjectPanel({ focused: true, onAction: async () => {}, project: { id: 'p', name: 'Project', kind: 'local', status: 'stopped',
    error, lastCompletedAt: null, terminals: [terminal('t', { sessionId: null, status: 'stopped', error: '对话打不开。', ...pane })] } })).includes('panel-error');
  assert.equal(bar('对话打不开。', {}), false, 'the pane’s conversation says it');
  assert.equal(bar('对话打不开。', { ownerShell: true }), true, 'the owner’s own terminal has no conversation to say it');
  assert.equal(bar('另一句话', {}), true);
});

test('splits have no title or status bars: a corner cluster (grip, restart, close), a restart over a stopped body, and the grip is what reorders them', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', { LeadStart: { LeadStart: () => React.createElement('div', { className: 'lead-start' }) } });
  const props = { project: { id: 'p', name: 'Project', kind: 'local', terminals: [terminal('shell', { title: '终端 1' }),
    terminal('codex', { title: '终端 2', cliActive: true, agent: 'codex' }), terminal('old', { title: '终端 3', status: 'exited' }),
    terminal('agy', { title: '终端 4', sessionId: null, status: 'codex', cliActive: true, agent: 'agy', nativeMode: 'agy-acp' })] },
    activeId: 'shell', fontSize: 14, setActiveId() {}, onExpand() {}, focused: true };
  const html = renderToStaticMarkup(React.createElement(ProjectTerminals, props));
  assert.doesNotMatch(html, /terminal-split-header|terminal-split-footer|split-status|session-label|PowerShell|CODEX/, 'no bars, no status text, no shell or agent label');
  assert.equal((html.match(/class="terminal-split-tools"/g) || []).length, 4, 'one cluster in each split');
  for (const name of ['重启 Project 终端 1', '关闭 Project 终端 2', '重启 Project 终端 4']) {
    assert.ok(html.includes(`aria-label="${name}"`), `${name}: an Antigravity conversation restarts too`);
  }
  assert.equal((html.match(/class="button secondary small terminal-split-restart"/g) || []).length, 1, 'only the stopped split has the restart over its body');
  const single = renderToStaticMarkup(React.createElement(ProjectTerminals, { ...props, project: { ...props.project, terminals: [props.project.terminals[1]] } }));
  assert.doesNotMatch(single, /terminal-split-tools|terminal-split-restart/, 'a lone terminal has neither (its header already restarts it)');
  const css = readCss('src/features/workspace/workspace.css');
  assert.deepEqual(css.blocks.filter(({ selector }) => /terminal-split-header|terminal-split-footer|split-status/.test(selector)), []);
  assertRule(css, '.terminal-split-tools', { position: 'absolute', opacity: '0', 'pointer-events': 'none',
    border: '1px solid var(--hairline)', background: 'var(--bg-card)' }, 'hidden, it takes no click; shown, no words come through it');
  assertRule(css, '.focus-mode .terminal-split-tools', { background: 'var(--bg-app)' });
  const shows = css.blocks.filter(({ selector, properties }) => selector.includes('.terminal-split-tools') && properties.opacity === '1');
  assert.deepEqual(shows.map(({ selectors, properties }) => [selectors, properties]), [[
    ['.terminal-split:is([data-tools-near], .drag-source) > .terminal-split-tools', '.terminal-split-tools:has(:focus-visible)'],
    { opacity: '1', 'pointer-events': 'auto', 'transition-duration': '0s' },
  ]], 'shown at the split’s top edge, while it is dragged or with the keyboard on a button; not by a hover or a focus elsewhere in the split');
  const { TERMINAL_SPLITS } = loadUI('workspace/useProjectReorder.ts', { motion: {}, 'held-turns.ts': {} });
  const split = { dataset: { terminalId: 'codex' } }, grip = { closest: selector => selector === '[data-terminal-id]' ? split : null };
  assert.deepEqual(TERMINAL_SPLITS.item({ closest: selector => selector === '.terminal-split-grip' ? grip : null }), { element: split, id: 'codex' });
  assert.equal(TERMINAL_SPLITS.item({ closest: () => null }), null, 'only the grip picks a split up');
});

test('a small card keeps one message box when its own start adds a split: the same box is handed the new split', () => {
  const { ProjectTerminals } = loadUI('terminal/ProjectTerminals.tsx', {
    react: { useRef: current => ({ current }), useMemo: make => make(), useState: initial => [initial, () => {}], useEffect() {} }, LeadStart: { LeadStart: leadStart },
  });
  const box = terminals => elements(ProjectTerminals({ project: { id: 'p', terminals }, focused: false, activeId: null, setActiveId() {} })).filter(node => node.type === leadStart);
  const [before] = box([terminal('shell')]), [after] = box([terminal('shell'), terminal('added', { sessionId: null, status: 'stopped' })]);
  assert.deepEqual([before.props.terminalId, after.props.terminalId, before.props.split], ['shell', 'added', true]);
  assert.equal(after.key, before.key, 'a key that follows the pane would mount the box anew and drop its words and its notice');
});
