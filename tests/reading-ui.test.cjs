const { registerImageSave } = require('../electron/app/application-ipc.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { sourceNodes } = require('./helpers/source-structure.cjs');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { choiceIdentity } = require('../src/features/agents/agent-screen.ts');
const { parseAgentScreen } = require('../src/features/agents/agent-screen.ts');
const en = require('../electron/locales/en.json');
const outboxLocales = path.join(__dirname, '../locale-additions-outbox.json');
if (fs.existsSync(outboxLocales)) Object.assign(en, JSON.parse(fs.readFileSync(outboxLocales, 'utf8')));
const historySnapshot = entries => ({ entries, paged: false, hasEarlier: false, loading: false, error: null, loadEarlier: async () => false, compact: async () => false });

// Components use test-only screen values until feat/screen-parser replaces the stub.
const fakeScreen = overrides => ({
  banner: { product: 'Claude Code', version: '2.1.293', model: 'Opus 5.5', effort: 'high', plan: 'Claude Max', directory: 'C:\\work\\demo-app' },
  status: { model: null, effort: null, context: 'ctx 4%', mode: 'manual mode on', notes: [] },
  choice: null, overlay: 'none', ...overrides,
});
const fakeChoice = () => ({
  kind: 'permission', title: 'Run this command?', context: ['$ echo hello', 'Reason: write hello.txt'],
  options: [
    { number: 1, label: 'Yes', detail: '', hotkey: 'y', selected: false },
    { number: 2, label: 'Always allow', detail: 'Commands starting with echo', hotkey: 'p', selected: true },
    { number: 3, label: 'No', detail: '', hotkey: 'esc', selected: false },
  ], hint: 'Enter to confirm · Esc to cancel',
});

// Transpile only these UI modules. No Electron, DOM, terminal or production parser is started.
// The project's team, for tests that drive the feed's hooks by hand: they replace the module whose hook reads it (src/shared/useSeatNames.ts).
const noTeam = { './useSeatNames.ts': { useSeatNames: () => new Map(), useTeam: () => ({ names: new Map(), conductor: false, lead: null }) } };

function loadUI(name, overrides = {}) {
  const filename = path.join(__dirname, '..', 'src', name);
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = mod.require.bind(mod);
  mod.require = name => {
    const key = name.startsWith('.') ? './' + path.basename(name) : name;
    if (name === 'react' && overrides.react) return { ...React, useSyncExternalStore: (_subscribe, snapshot) => snapshot(), ...overrides.react };
    // Stubbed screen modules keep their pure helpers (bindApproval, choiceIdentity) unless a test replaces them too.
    if (Object.hasOwn(overrides, key) && key === './terminal-screen') return { ...require('../src/features/terminal/terminal-screen.ts'), subscribeScreen: () => () => {}, subscribeParsed: () => () => {}, ...overrides[key] };
    if (Object.hasOwn(overrides, key) && key === './agent-screen') { const { choiceIdentity, waitingTitle } = require('../src/features/agents/agent-screen.ts'); return { choiceIdentity, waitingTitle, ...overrides[key] }; }
    if (Object.hasOwn(overrides, key)) return overrides[key];
    if (name.endsWith('.css')) return {};
    if (key === './VoiceButton') return { VoiceButton: ({ disabled }) => React.createElement('button', { type: 'button', className: 'icon-button voice-button', disabled, 'aria-label': 'Voice input' }) };
    // Every icon renders as a plain svg carrying its class name.
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: () => props => React.createElement('svg', { className: props.className }) });
    if (key === './i18n') return { currentLanguage: () => 'en', t: (text, values = {}) => (en[text] ?? text).replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match) };
    if (key === './platform') return { isMac: true, isLinux: false, isWindows: false };
    if (key === './routing-command.ts') return loadUI('shared/routing-command.ts', overrides);
    if (key === './reading-command') return require('../src/features/reading/reading-command.ts');
    if (key === './reply-files') return require('../src/features/reading/reply-files.ts');
    if (key === './reading-paths') return { pathTooltip: () => 'Ctrl+click to show in File Explorer', markReadingPaths() {} };
    if (key === './PathText') return { PathText: ({ text }) => text };
    if (key === './useReadingPaths') return { useReadingPaths: () => ({ ref: (overrides.react || React).useRef(null) }) };
    if (key === './ReadingTerminalPopup') return { ReadingTerminalPopup: function ReadingTerminalPopup() { return null; } };
    if (key === './AgentCommandRun') return { AgentCommandRun: () => null };
    if (key === './CliNotice') return loadUI('features/reading/CliNotice.tsx', overrides);
    if (key === './Markdown') return loadUI('features/reading/Markdown.tsx', overrides);
    if (key === './composer-hints') return loadUI('features/reading/composer-hints.ts', overrides);
    if (key === './ConversationFeed') return loadUI('features/reading/ConversationFeed.tsx', overrides);
    if (key === './MemoryLine') return loadUI('features/reading/MemoryLine.tsx', overrides);
    if (key === './useLongMarkdown') return loadUI('features/reading/useLongMarkdown.ts', overrides);
    if (key === './useVisibleTail') return loadUI('features/reading/useVisibleTail.ts', overrides);
    if (key === './PendingPromptEntries') return loadUI('features/reading/PendingPromptEntries.tsx', overrides);
    if (key === './ReadingQuote') return loadUI('features/reading/ReadingQuote.tsx', overrides);
    if (key === './MessageMenu') return loadUI('features/reading/MessageMenu.tsx', overrides);
    if (key === './IconButton') return loadUI('shared/IconButton.tsx', overrides);
    if (key === './NativeToast') return loadUI('features/native-session/NativeToast.tsx', overrides);
    if (key === './message-menu') return require('../src/features/reading/message-menu.ts');
    if (key === 'react-dom') return { createPortal: node => node };
    if (key === './message-quote') return require('../src/features/reading/message-quote.ts');
    // Its state is the point of it: every loaded view gets a fresh copy, so no test depends on another's terminals.
    if (key === './reading-ready') return loadUI('features/reading/reading-ready.ts');
    if (key === './WaitingCard') return loadUI('features/reading/WaitingCard.tsx');
    if (key === './Timeline') return loadUI('features/reading/Timeline.tsx');
    if (key === './ResultCard') return loadUI('features/reading/ResultCard.tsx');
    if (key === './ReplyQuote') return loadUI('features/reading/ReplyQuote.tsx', overrides);
    if (key === './user-speaker.ts') return loadUI('features/reading/user-speaker.ts', overrides);
    // No team unless a test gives one: the views here are driven by hand, and the team's own reads are tests/speaker-names.test.cjs's.
    if (key === './useSeatNames.ts') return noTeam[key];
    if (key === './result-round') return require('../src/features/reading/result-round.ts');
    if (key === './typing') return require('../src/features/reading/typing.ts');
    if (key === './image-thumbnail') return require('../src/shared/image-thumbnail.ts');
    if (key === './image-input') return require('../src/features/reading/image-input.ts');
    // Width fitting needs a real box; here the composer shows its longest hint.
    if (key === './useFittingHint') return { ...require('../src/shared/useFittingHint.ts'), useFittingHint: (box, hints) => hints[0] };
    if (key === './cli-input') return loadUI('features/reading/cli-input.ts', overrides);
    if (key === './useComposerHistory') return loadUI('features/reading/useComposerHistory.ts', overrides);
    if (key === './useHeldTrue') return loadUI('features/reading/useHeldTrue.ts', overrides);
    if (key === './useCommandPalette') return loadUI('features/reading/useCommandPalette.ts', overrides);
    if (key === './CommandList') return loadUI('features/reading/CommandList.tsx', overrides);
    if (key === './markdown-escape') return require('../src/features/reading/markdown-escape.ts');
    if (key === './pasted-pictures') return require('../src/features/reading/pasted-pictures.ts');
    // Module B's split pane and its state are not under test here.
    if (key === './BackgroundPane') return { BackgroundPane: () => null };
    if (key === './subagent-splits.ts') return { closeSplit() {}, splitsOf: () => [], useSplits: () => [] };
    if (key === './UserAvatar') return { UserAvatar: () => React.createElement('svg') };
    if (key === './file-popup') return { showPopup: () => {}, closePopup: () => {}, usePopup: () => null };
    return originalRequire(name);
  };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText, filename);
  return mod.exports;
}

function projectHeaderHarness(t) {
  const previousWindow = globalThis.window, previousDocument = globalThis.document;
  const slots = [], effects = [], listeners = new Map(), focused = [], started = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], value => { slots[index] = value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(callback, deps) {
      const index = cursor++, previous = slots[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: callback() }; });
    },
  };
  globalThis.window = { innerWidth: 1600, agentrix: { startTerminal: id => { started.push(id); return Promise.resolve({ ok: true }); } } };
  globalThis.document = {
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: (name, listener) => { if (listeners.get(name) === listener) listeners.delete(name); },
  };
  t.after(() => {
    for (const slot of slots) slot?.cleanup?.();
    globalThis.window = previousWindow; globalThis.document = previousDocument;
  });
  const { ProjectPanel } = loadUI('features/workspace/ProjectPanel.tsx', {
    react: hooks,
    './ProjectTerminals': { ProjectTerminals: () => null },
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeTells: () => false },
    './ActivityPane': { ActivityPane: () => null },
    './SubagentChip': { SubagentChip: () => null },
    './BackgroundBadge': { BackgroundBadge: () => null },
    './ProjectImageDialog': { ProjectImageDialog: () => null },
    './IconButton': loadUI('shared/IconButton.tsx'),
    './active-terminal': { useActiveTerminal: () => null, setActiveTerminal() {} },
    './voice-input': { useVoice: () => ({ recording: null }) },
    './shortcuts': { shortcut: () => '' },
    './time': { relativeTime: () => '' },
    './i18n': { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]) },
  });
  const props = {
    project: { id: 'project', name: 'Example', path: '/example', branch: 'main', status: 'codex',
      unread: 0, cliActive: true, codexActivity: 'unknown', agent: 'codex', error: null, lastCompletedAt: null,
      terminals: [{ id: 'terminal', sessionId: 'session', status: 'codex', cliActive: true }] },
    index: 0, hidden: false, focused: false, activityOpen: true, fontSize: 12, now: 0,
    onFocus: id => focused.push(id), onAction: promise => promise, onError: assert.fail, onOpenLink() {}, onRevealProject() {},
  };
  const render = () => {
    cursor = 0;
    const root = ProjectPanel(props);
    while (effects.length) effects.shift()();
    return elements(root);
  };
  return { props, render, listeners, focused, started };
}

test('the active project badge uses the CLI short name and retains the Codex fallback', t => {
  const h = projectHeaderHarness(t);
  for (const [agent, name] of [['claude', 'Claude'], ['codex', 'Codex'], [null, 'Codex']]) {
    h.props.project.agent = agent;
    const badge = h.render().find(node => node.props.className?.startsWith('status-badge'));
    assert.equal(badge.props.title, `${name} 会话中`);
  }
});

test('only a focused project with the activity toggle off omits the header actions, at every window width, and no card header has a mode toggle', t => {
  const h = projectHeaderHarness(t);
  for (const width of [1600, 1000, 800]) for (const focused of [false, true]) for (const activityOpen of [false, true]) {
    window.innerWidth = width;
    Object.assign(h.props, { focused, activityOpen });
    const nodes = h.render(), visible = !focused || activityOpen;
    const label = `${width}px, focused=${focused}, activityOpen=${activityOpen}`;
    assert.equal(nodes.some(node => node.props.className?.startsWith('status-badge')), visible, `status: ${label}`);
    // There is no terminal / reading switch anywhere: a conversation pane always reads.
    assert.equal(nodes.some(node => node.props.label === '切换到终端' || node.props.label === '阅读视图：按文档排版显示对话'), false, `no mode toggle: ${label}`);
    assert.equal(nodes.some(node => node.props.className === 'panel-menu-anchor'), visible, `more menu: ${label}`);
    assert.equal(nodes.find(node => node.props.className === 'panel-name').props.children[0].props.children, 'Example');
  }
});

// The narrow window hides the activity pane in CSS, so its sub-agent rows are reached from the header of the expanded project.
test('the sub-agent chip is in the header of an expanded project only: never on a small card, and the header stays a one-row control cluster', t => {
  const h = projectHeaderHarness(t), chips = () => h.render().filter(node => node.type?.name === 'SubagentChip');
  for (const activityOpen of [false, true]) {
    Object.assign(h.props, { focused: false, activityOpen });
    assert.equal(chips().length, 0, `a small card has no chip (activityOpen=${activityOpen})`);
    h.props.focused = true;
    const [chip] = chips();
    assert.equal(chips().length, 1, `an expanded project has one (activityOpen=${activityOpen})`);
    assert.equal(chip.props.terminal.id, 'terminal', 'for the terminal in use');
  }
  h.props.focused = true; h.props.project.terminals = [];
  assert.equal(chips().length, 0, 'no terminal, no chip');
  const css = readCss('src/features/workspace/workspace.css'), narrow = '@media (max-width: 1000px)';
  assertRule(css, '.subagent-chip-anchor', { display: 'none' }, 'hidden by default');
  assert.equal(css.rule('.subagent-chip-anchor', narrow).display, 'block', 'shown only where the pane is hidden');
  assert.equal(css.rule('.activity-pane, .project-panel.has-activity::before', narrow).display, 'none', 'the pane-hiding rule this one pairs with');
});

test('the unread status button still opens a grid card with either activity toggle setting', t => {
  const h = projectHeaderHarness(t);
  h.props.project.unread = 1;
  for (const activityOpen of [false, true]) {
    h.props.activityOpen = activityOpen;
    const button = h.render().find(node => node.props.className?.includes('status-button'));
    assert.equal(button.type, 'button'); button.props.onClick();
  }
  assert.deepEqual(h.focused, ['project', 'project']);
});

test('a project panel passes its hidden state to its terminal grid', t => {
  const h = projectHeaderHarness(t);
  for (const hidden of [true, false]) {
    h.props.hidden = hidden;
    assert.equal(h.render().find(node => node.type?.name === 'ProjectTerminals').props.visible, !hidden);
  }
});

test('the project badge follows the work gate for orphan receipts and genuinely open jobs', t => {
  const { CompletionWork } = require('../electron/completion-work.cjs');
  const work = new CompletionWork({ now: () => 2000 }), h = projectHeaderHarness(t);
  t.after(() => work.reset());
  h.props.project.agent = 'claude';
  const record = value => work.record({ timestamp: new Date(2000).toISOString(), ...value }, 'claude');
  const badge = () => {
    h.props.project.codexActivity = work.state({ state: 'complete' });
    return renderToStaticMarkup(h.render().find(node => node.props.className?.startsWith('status-badge')));
  };
  record({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification><task-id>old-shell</task-id><tool-use-id>old-launch</tool-use-id><status>killed</status></task-notification>' });
  assert.match(badge(), /status-badge is-complete/); assert.match(badge(), /本轮已完成/);
  h.props.project.unread = 1;
  assert.match(badge(), /status-badge is-review/); assert.match(badge(), /等待你查看/);
  record({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'job', input: { command: 'npm test', run_in_background: true } }] } });
  assert.match(badge(), /status-badge is-working/); assert.match(badge(), /正在处理/);
});

test('a stopped single terminal can restart while the focused header actions are hidden', t => {
  const h = projectHeaderHarness(t);
  Object.assign(h.props, { focused: true, activityOpen: false });
  for (const status of ['stopped', 'exited']) {
    h.props.project.terminals[0].status = status;
    const restart = h.render().find(node => node.props['aria-label'] === '重新启动');
    assert.ok(restart); restart.props.onClick();
  }
  assert.deepEqual(h.started, ['terminal', 'terminal']);
});

test('hiding the header actions closes its open menu and removes the dismiss listener without reopening it later', t => {
  const h = projectHeaderHarness(t);
  h.props.activityOpen = false;
  const openMenu = () => {
    h.render().find(node => node.props.label === 'Example 的更多操作').props.onClick();
    assert.ok(h.render().some(node => node.props.role === 'menu'));
    assert.equal(h.listeners.size, 1);
  };
  const closedMenu = () => {
    assert.equal(h.render().some(node => node.props.role === 'menu'), false);
    assert.equal(h.listeners.size, 0);
  };
  openMenu(); h.props.focused = true; closedMenu();
  h.props.activityOpen = true; closedMenu();
  openMenu(); h.props.activityOpen = false; closedMenu();
  h.props.activityOpen = true; closedMenu();
});

test('named timeline heads show their time even in the same minute as the previous step', () => {
  const { TimelineStep, stepTime } = loadUI('features/reading/Timeline.tsx');
  const at = new Date(2026, 9, 17, 16, 16, 20).getTime();
  for (const who of ['你', 'Claude Code', 'Codex']) {
    const html = renderToStaticMarkup(React.createElement(TimelineStep, {
      at, kind: who === '你' ? 'user' : 'agent', who, showTime: false, mark: null,
    }, 'message'));
    assert.ok(html.includes(`<b class="reading-step-label">${who}</b><time dateTime="${new Date(at).toISOString()}">${stepTime(at)}</time>`), who);
  }
});

test('child replies and tools show minute changes without adding main rail nodes', () => {
  const { AgentTurnItem } = loadUI('features/reading/Timeline.tsx');
  const at = new Date(2026, 9, 17, 16, 16, 40).getTime();
  for (const kind of ['message', 'tools']) {
    const render = showTime => renderToStaticMarkup(React.createElement(AgentTurnItem, { at, kind, showTime, mark: null }, 'step'));
    assert.doesNotMatch(render(false), /<time|reading-step-head|reading-node|class="reading-step /);
    assert.match(render(true), /<time dateTime=/);
    if (kind === 'tools') assert.match(render(true), /step<time/);
  }
});

test('choice identity survives cursor redraws and changes for the next menu', () => {
  const choice = fakeChoice();
  assert.equal(choiceIdentity(choice), choiceIdentity({ ...choice, options: choice.options.map(option => ({ ...option, selected: !option.selected })) }));
  assert.notEqual(choiceIdentity(choice), choiceIdentity({ ...choice, title: 'Select effort' }));
  assert.notEqual(choiceIdentity(choice), choiceIdentity({ ...choice, options: choice.options.slice(1) }));
});

test('screen parser stub preserves its replacement contract', () => {
  for (const agent of ['claude', 'codex']) assert.deepEqual(parseAgentScreen(agent, ['anything']), {
    banner: null, status: { model: null, effort: null, context: null, mode: null, notes: [] }, choice: null, overlay: 'none',
  });
});

test('welcome renders CLI metadata and the cached agent commands without a terminal toggle', () => {
  const { ReadingWelcome } = loadUI('features/reading/ReadingWelcome.tsx');
  for (const agent of ['claude', 'codex']) {
    const names = agent === 'claude' ? ['/init', '/help', '/status', '/review'] : ['/init', '/status', '/review', '/permissions'];
    const commands = [...names, '/model'].map(name => ({ name, source: 'builtin', description: '审查代码', view: 'reading' }));
    const html = renderToStaticMarkup(React.createElement(ReadingWelcome, { agent, screen: fakeScreen(), commands, complete: () => {}, disabled: false }));
    assert.match(html, /Claude Code/); assert.match(html, /v2\.1\.293/); assert.match(html, /Opus 5\.5/); assert.match(html, /high/);
    assert.match(html, /Claude Max/); assert.match(html, /C:\\work\\demo-app/); assert.match(html, /Review code/);
    assert.equal((html.match(/<button/g) ?? []).length, names.length);
    for (const name of names) assert.ok(html.includes(name));
    assert.doesNotMatch(html, /切换到终端|Switch to terminal|\/model/);
  }
});

test('welcome uses startup spinner and status model before a banner is available', () => {
  const { ReadingWelcome } = loadUI('features/reading/ReadingWelcome.tsx');
  const screen = fakeScreen({ banner: null, status: { model: 'GPT-6.1-Sol', effort: 'high', context: null, mode: null, notes: [] } });
  const html = renderToStaticMarkup(React.createElement(ReadingWelcome, { agent: 'codex', screen, commands: [], complete: () => {}, disabled: false }));
  assert.match(html, /Codex/); assert.match(html, /Starting…/); assert.match(html, /loading-spinner/); assert.match(html, /GPT-6\.1-Sol/);
});

test('welcome without a banner settles to the agent name and parsed status without a spinner', () => {
  const { ReadingWelcome } = loadUI('features/reading/ReadingWelcome.tsx');
  const html = renderToStaticMarkup(React.createElement(ReadingWelcome, {
    agent: 'claude', screen: fakeScreen({ banner: null }), commands: [], complete() {}, disabled: false, starting: false,
  }));
  assert.match(html, /Claude Code/); assert.doesNotMatch(html, /Starting…|loading-spinner/);
  const withModel = renderToStaticMarkup(React.createElement(ReadingWelcome, {
    agent: 'claude', screen: fakeScreen({ banner: null, status: { model: 'Opus 5.5', effort: 'high', notes: [] } }), commands: [], complete() {}, disabled: false, starting: false,
  }));
  assert.match(withModel, /Opus 5\.5/); assert.match(withModel, /high/); assert.doesNotMatch(withModel, /Starting…|loading-spinner/);
});

// The messages not in the conversation yet are the feed's inserts, one card each, placed by time (ReadingView): the tests read them as one card holding
// every one of them, after the feed, and as an empty card when there is none.
function pendingCard(feed) {
  const cards = (feed.props.inserts ?? []).filter(insert => insert.key.startsWith('pending:')).map(insert => insert.node);
  if (!cards.length) return React.createElement(function PendingPromptEntries() { return null; }, { prompts: [], queued: () => false, undelivered: () => false });
  return React.createElement(cards[0].type, { ...cards[0].props, prompts: cards.flatMap(card => card.props.prompts) });
}
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement(node)) return [];
  const own = [node, ...elements(node.props.children)];
  return node.props.inserts ? [...own, pendingCard(node)] : own;
}

const composerRows = (agent, activity = 'idle', draft = '') => [
  ...(activity === 'working' ? [agent === 'claude' ? '✶ Swooping… (12s)' : '• Working (12s • esc to interrupt)'] : []),
  ...(activity === 'shell' ? agent === 'claude' ? ['! sleep 10', '  ⎿ Running…'] : ['• Running shell command (12s · esc to interrupt)'] : []),
  ...(agent === 'claude' ? ['────', '❯ ' + draft, '────', '  ⏸ manual mode on']
    : ['› ' + draft, '', 'GPT-6.1-Sol high · C:\\work', '? for shortcuts']),
];

// Run ReadingView's composer handlers and effect cleanup without starting a browser or Electron.
function dictationHarness(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slots = [], effects = [], written = [], pasted = [], echoed = [], terminalFocused = [];
  let cursor = 0, root, insert, stateWrites = 0;
  const listeners = new Map();
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!Object.hasOwn(slots, index)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { stateWrites++; slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!Object.hasOwn(slots, index)) slots[index] = { current: initial };
      return slots[index];
    },
    useMemo(make) { cursor++; return make(); },
    useEffect(effect, deps) {
      const index = cursor++, previous = slots[index];
      if (previous && deps && deps.length === previous.deps?.length && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      const slot = slots[index] = { deps, cleanup: previous?.cleanup };
      effects.push(() => { slot.cleanup?.(); slot.cleanup = effect(); });
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const previousWindow = globalThis.window, previousDocument = globalThis.document, previousTextarea = globalThis.HTMLTextAreaElement;
  globalThis.HTMLTextAreaElement = class {};
  const node = Object.assign(new HTMLTextAreaElement(), { value: '', selectionStart: 0, selectionEnd: 0, dataset: {}, disabled: false,
    matches: selector => selector.split(/,\s*/).includes('textarea'),
    focus() { if (!node.disabled) document.activeElement = node; },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
  });
  const composer = { matches: () => false, focus() { document.activeElement = composer; } };
  const popupInput = { focus() { terminalFocused.push(props.terminal.id); document.activeElement = popupInput; } };
  const editables = new Set([node, composer]), readingView = { contains: target => editables.has(target) };
  globalThis.document = { activeElement: node, body: {}, getElementById: () => null, createElement: () => ({ innerHTML: '', querySelectorAll: () => [] }) };
  globalThis.window = { addEventListener: (name, take) => listeners.set(name, take), removeEventListener: name => listeners.delete(name), agentrix: {
    terminalCommands: async () => ({ ok: true, value: [] }),
    writeTerminal: (id, text) => written.push({ id, text }),
    pasteTerminal: async (id, text) => { pasted.push({ id, text }); return { ok: true }; },
  } };
  const props = { projectId: 'project', terminal: { id: 'dictation', sessionId: 'session', agent: 'codex', cliActive: true, needsInput: null },
    autoFocus: false, onShowTerminal() {}, onError: message => assert.fail(message), onOpenLink() {},
  };
  const screen = fakeScreen({ status: { model: 'fixture', effort: null, context: null, mode: null, notes: [] } });
  const { ReadingView } = loadUI('features/reading/ReadingView.tsx', {
    react: hooks, dompurify: { default: () => ({ sanitize: html => html }) },
    './action-text': {}, './cli-panel': require('../src/features/reading/cli-panel.ts'),
    './pending-prompts': require('../src/features/reading/pending-prompts.ts'),
    './voice-input': { dictateInto: (id, take) => { insert = take; return () => { insert = null; }; } },
    './terminal-screen': { useScreen: () => ({ rows: composerRows(props.terminal.agent) }), readScreen: () => ({ rows: composerRows(props.terminal.agent) }) },
    './agent-screen': { parseAgentScreen: () => screen },
    './ReadingWelcome': {}, './ReadingChoice': {}, './ReadingQuestion': {},
    './reading-mode': { setChoiceVisible() {} },
    './useStickToBottom': { useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, holdPosition() {}, toBottom() {} }) },
    './useReadingConversation': { conversationKey: (id, session) => JSON.stringify([id, session]), useReadingHistory: () => historySnapshot([]) },
    './useVisibleTail': { blocks: () => [], conversationTurns: () => [], useVisibleTail: () => ({ earlier: 0, visible: [] }) },
    './useMentions': { useMentions: () => ({ open: false, keys: () => false }) }, './MentionPalette': {},
    './usePendingPrompts': { usePendingPrompts: () => ({ pending: [], echo: (text, images) => { echoed.push({ text, images }); return null; }, cancelEcho() {} }) },
    './PendingPromptEntries': {}, './markdown-parse': {}, './FileCards': {},
    './reading-welcome': { useWelcomeStarting: () => false },
    './image-thumbnail': { thumbnail: async () => 'data:image/png;base64,picture' },
    ...overrides,
  });
  const render = () => {
    const hadPopup = root && elements(root).some(element => element.type?.name === 'ReadingTerminalPopup');
    cursor = 0; root = ReadingView(props);
    // The public component routes managed SDK sessions before mounting the legacy TUI reader.
    if (typeof root.type === 'function') root = root.type(root.props);
    if (root.props.ref) root.props.ref.current = readingView;
    const box = elements(root).find(element => element.type === 'textarea');
    box.props.ref.current = node; node.value = box.props.value; node.disabled = box.props.disabled;
    const composerBox = elements(root).find(element => /\breading-composer\b/.test(element.props.className));
    if (composerBox.props.ref) composerBox.props.ref.current = composer;
    // Removing the focused popup drops browser focus to body before the parent's layout effects run.
    if (hadPopup && !elements(root).some(element => element.type?.name === 'ReadingTerminalPopup') && document.activeElement === popupInput) document.activeElement = document.body;
    while (effects.length) effects.shift()();
    const popup = elements(root).find(element => element.type?.name === 'ReadingTerminalPopup');
    // The real popup mounts xterm and calls terminal.focus() before onReady.
    if (popup && !hadPopup && popup.props.focus !== false) popupInput.focus();
    popup?.props.onReady();
    return box;
  };
  const unmount = () => { for (const slot of slots) if (slot?.cleanup) { slot.cleanup(); slot.cleanup = undefined; } };
  // Mounting the same view again, as switching to the raw terminal and back does: the component's state is gone.
  const remount = () => { unmount(); slots.length = 0; effects.length = 0; render(); return render(); };
  t.after(() => {
    unmount(); globalThis.window = previousWindow; globalThis.document = previousDocument;
    if (previousTextarea === undefined) delete globalThis.HTMLTextAreaElement; else globalThis.HTMLTextAreaElement = previousTextarea;
  });
  render(); render();
  return { props, screen, node, composer, popupInput, editables, terminalFocused, written, pasted, echoed, render, unmount, remount, tree: () => root,
    popup: () => elements(root).find(element => element.type?.name === 'ReadingTerminalPopup'),
    command(text) { listeners.get('agentrix:command')({ detail: { terminalId: props.terminal.id, text }, preventDefault() {} }); render(); },
    // The second argument is what Enter used to pass: a view must put the words in whatever the controller says.
    dictate: text => { insert(text, true); render(); },
    edit: text => { render().props.onChange({ target: { value: text } }); render(); },
    press(key, modifiers = {}) {
      const event = { key, currentTarget: node, nativeEvent: {}, ...modifiers, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
      render().props.onKeyDown(event); render(); return event;
    },
    async tick(ms) { t.mock.timers.tick(ms); for (let i = 0; i < 12; i++) await Promise.resolve(); render(); },
    // Timers and their promises without a render: what the view asks React for shows in stateWrites.
    async advance(ms) { t.mock.timers.tick(ms); for (let i = 0; i < 12; i++) await Promise.resolve(); },
    stateWrites: () => stateWrites,
  };
}

test('the reading composer uses the shared microphone beside send, with the same disabled state as its input', t => {
  const VoiceButton = () => null, h = dictationHarness(t, { './VoiceButton': { VoiceButton } });
  const microphone = () => elements(h.tree()).find(node => node.type === VoiceButton).props;
  assert.deepEqual([microphone().terminalId, microphone().sessionId, microphone().size, microphone().disabled], ['dictation', 'session', 15, false]);
  h.props.handoff = { locked: true, incoming: null, offer() {}, take() {} }; h.render();
  assert.equal(microphone().disabled, h.render().props.disabled); assert.equal(microphone().disabled, true);
  h.props.handoff.locked = false; h.render(); assert.equal(microphone().disabled, false);
});

const outboxTexts = h => elements(h.tree()).find(node => node.props.className === 'reading-outbox')?.props.children[1].props.children.map(item => item.props.children[0].props.children) ?? [];
// The notice for our own words left unsubmitted in the CLI's input: its words and its buttons by label.
function leftoverNotice(h) {
  const notice = elements(h.tree()).find(node => node.props.className === 'reading-leftover'), item = notice?.props.children[1].props.children;
  return item && { title: notice.props.children[0].props.children, text: item.props.children[0].props.children,
    actions: Object.fromEntries(elements(item).filter(child => child.type === 'button').map(button => [button.props.children, button.props])) };
}

function workingComposerHarness(t, agent, overrides = {}) {
  let clock = 10000, sequence = 0;
  t.mock.method(Date, 'now', () => clock);
  const prompts = require('../src/features/reading/pending-prompts.ts');
  let state = prompts.createPendingPrompts('session');
  const view = { working: true, draft: '', records: [], accept: true, retain: false };
  const filename = agent === 'claude' ? 'claude-idle-2-1-296.txt' : 'codex-fresh-default.txt';
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/screens', filename), 'utf8').split(/\r?\n/);
  const inputRow = fixture.findLastIndex(row => /^\s*[❯›](?:\s|$)/.test(row));
  assert.ok(inputRow >= 0);
  const rows = () => view.rows ?? [
    ...(view.working ? [agent === 'claude' ? '✶ Swooping… (12s)' : '• Working (12s · esc to interrupt)'] : []),
    ...fixture.flatMap((row, index) => index === inputRow ? view.draft.split(/\r?\n/).map((line, part) => (part ? '  ' : agent === 'claude' ? '❯ ' : '› ') + line) : [row]),
  ];
  const listeners = new Set(); let revision = 0, parse = 1, cached, h;
  const capture = () => { const next = rows(); if (JSON.stringify(next) !== JSON.stringify(cached)) revision++; cached = next; };
  const frame = () => {
    if (!cached || !view.pending) capture();
    return { rows: cached, pending: !!view.pending, parsed: true, parse, revision, epoch: view.epoch ?? 1,
      sessionId: h?.props.terminal.sessionId ?? 'session', agent, agentVersion: view.agentVersion };
  };
  const parsed = (render = true) => { capture(); parse++; for (const listener of listeners) listener(frame()); if (render) h?.render(); };
  const subscribe = (_id, listener) => { listeners.add(listener); return () => listeners.delete(listener); };
  h = dictationHarness(t, {
    './terminal-screen': { useScreen: frame, readScreen: () => { view.beforeRead?.(); return frame(); }, subscribeScreen: subscribe, subscribeParsed: subscribe },
    './agent-screen': { parseAgentScreen },
    './useReadingConversation': { useReadingHistory: () => historySnapshot(view.records) },
    './usePendingPrompts': { usePendingPrompts: () => {
      state = prompts.reconcilePendingPrompts(state, 'session', view.records, clock);
      return { pending: state.prompts,
        echo(text, images) { const id = 'working-' + ++sequence; state = prompts.addPendingPrompt(state, id, text, clock, images); h.echoed.push({ text, images }); return id; },
        cancelEcho(id) { state = prompts.removePendingPrompt(state, id); },
      };
    } },
    ...overrides,
  });
  Object.assign(h.props.terminal, { id: 'working-' + agent, agent, codexActivity: 'working' });
  window.agentrix.terminalCommands = async () => ({ ok: true, value: [{ name: '/status', source: 'builtin', description: '', view: 'terminal' }] });
  window.agentrix.pasteTerminal = async (id, text, sessionId) => {
    h.pasted.push({ id, text }); view.draft += text;
    require('../src/features/terminal/terminal-screen.ts').recordScreenPaste(id, sessionId, text, true);
    return { ok: true };
  };
  window.agentrix.writeTerminal = (id, text) => {
    h.written.push({ id, text });
    if (text === '\x15') view.draft = view.clearOneLine ? view.draft.split('\n').slice(0, -1).join('\n') : '';
    if (text === '\r' && view.accept && view.draft) {
      view.records.push({ id: 'receipt-' + ++sequence, role: 'user', text: view.draft, at: clock, queued: view.working });
      if (!view.retain) view.draft = '';
    }
  };
  h.render();
  return { ...h, view, parsed, subscribe, frame,
    async drain() { const pending = view.pending; view.pending = false; parsed(false); for (let i = 0; i < 24; i++) await Promise.resolve(); view.pending = pending; },
    async tick(ms) { clock += ms; if (!view.pending || view.parsed) parsed(); await h.tick(ms); },
    async advance(ms, notify = true) { clock += ms; if (notify && (!view.pending || view.parsed)) parsed(false); await h.advance(ms); } };
}

test('reading shows an unverified CLI command disabled and does not send the typed command', async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.terminal.id = 'blocked-cli-command';
  h.props.onError = message => errors.push(message);
  h.view.agentVersion = '2.1.316';
  window.agentrix.terminalCommands = async () => ({ ok: true, value: [{ name: '/fast', source: 'builtin', description: '' }] });
  await h.tick(0);
  h.edit('/fast');
  const option = () => elements(h.tree()).find(node => node.props.role === 'option');
  const send = () => elements(h.tree()).find(node => /\breading-send\b/.test(node.props.className));
  assert.equal(option().props['aria-disabled'], true);
  assert.match(option().props.title, /This Claude Code version is unverified/);
  assert.equal(send().props.disabled, true);
  h.press('Enter');
  h.edit('/fast on'); h.press('Enter');
  await h.tick(0);
  assert.deepEqual(h.written, []);
  assert.match(errors.at(-1), /This Claude Code version is unverified/);
  h.view.agentVersion = '2.1.331'; h.edit('/fast');
  assert.equal(option().props['aria-disabled'], undefined);
  assert.equal(send().props.disabled, false);
});

test('a WaitingCard popup closes after its prompt ends and the held message sends', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
  h.popup().props.onClose(); h.render(); h.render();
  elements(h.tree()).find(node => node.type?.name === 'WaitingCard').props.onOpenTerminal(); h.render(); h.render();
  assert.ok(h.popup()); h.edit('after answering'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['after answering']);
  delete h.view.rows; h.render(); h.render(); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.equal(h.popup(), undefined);
  assert.deepEqual(h.view.records.map(record => record.text), ['after answering']); assert.deepEqual(outboxTexts(h), []);
});

for (const olderReceipt of [false, true]) test(`an interrupted automatic paste still in the input finishes with one Enter and no second paste${olderReceipt ? ' despite older identical history' : ''}`, async t => {
  const h = workingComposerHarness(t, 'claude');
  if (olderReceipt) h.view.records.push({ id: 'older-identical', role: 'user', text: 'finish this paste', at: Date.now() - 10000 });
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit('finish this paste'); h.press('Enter');
  delete h.view.rows; h.render(); h.render(); await h.tick(0); assert.equal(h.pasted.length, 1);
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); await h.tick(400);
  assert.deepEqual(h.written, []); assert.deepEqual(outboxTexts(h), ['finish this paste']);
  delete h.view.rows; h.render(); h.render(); await h.tick(0); h.render();
  h.view.records = [...h.view.records]; h.render(); h.render();
  await h.tick(10000);
  assert.deepEqual(h.written.map(write => write.text), ['\r']);
  assert.deepEqual(h.pasted.map(paste => paste.text), ['finish this paste']);
  assert.equal(h.view.records.filter(record => record.id !== 'older-identical').length, 1); assert.deepEqual(outboxTexts(h), []);
});

test('an interrupted paste positively refused before arrival retries once on parsed empty input', async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  let refuse;
  window.agentrix.pasteTerminal = () => new Promise(resolve => { refuse = () => resolve({ ok: false, error: 'refused before paste' }); });
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit('try the refused paste'); h.press('Enter');
  delete h.view.rows; h.render(); h.render(); await h.tick(0); assert.equal(typeof refuse, 'function');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); refuse(); await h.tick(0);
  window.agentrix.pasteTerminal = paste;
  delete h.view.rows; h.render(); h.render(); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['try the refused paste']);
  assert.deepEqual(h.written.map(item => item.text), ['\r']); assert.deepEqual(outboxTexts(h), []);
});

test('a paste accepted just before changing splits finishes once, even before the send is remembered', async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  let finish;
  window.agentrix.pasteTerminal = async (...args) => {
    const accepted = await paste(...args);
    await new Promise(resolve => { finish = resolve; });
    return accepted;
  };
  h.edit('accepted before switching'); h.press('Enter'); await h.tick(0);
  assert.equal(h.pasted.length, 1);
  h.props.active = false; h.render(); finish(); await h.tick(0);
  assert.deepEqual(h.written, []);
  h.props.active = true; h.render(); await h.tick(0); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['accepted before switching']);
  assert.deepEqual(h.written.map(item => item.text), ['\r']);
  assert.deepEqual(h.view.records.map(record => record.text), ['accepted before switching']);
  h.view.records = [...h.view.records]; h.render(); h.render();
  assert.deepEqual(outboxTexts(h), []);
});

test('two IPC paste rejections leave a retrievable message with its own reason', async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.onError = error => errors.push(error);
  window.agentrix.pasteTerminal = async () => ({ ok: false, error: 'paste rejected' });
  h.edit('try twice'); h.press('Enter'); await h.tick(0); await h.tick(0); await h.tick(700);
  assert.deepEqual(errors, ['paste rejected', 'paste rejected']);
  assert.deepEqual(h.written, []);
  assert.deepEqual(outboxTexts(h), ['try twice']);
  assert.equal(outboxReason(h), 'The message could not be pasted into the terminal. The retry also failed. Retrieve the message and send it again.');
});

test('an interrupted paste with no arrival proof stays held without a second write', async t => {
  const h = workingComposerHarness(t, 'claude');
  let acknowledge, requests = 0;
  window.agentrix.pasteTerminal = () => { requests++; return new Promise(resolve => { acknowledge = () => resolve({ ok: true }); }); };
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit('ambiguous paste'); h.press('Enter');
  delete h.view.rows; h.render(); h.render(); await h.tick(0);
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); acknowledge(); await h.tick(0);
  delete h.view.rows; h.render(); h.render(); await h.tick(10000); await h.tick(10000);
  assert.equal(requests, 1); assert.deepEqual(h.written, []); assert.deepEqual(outboxTexts(h), ['ambiguous paste']);
});

for (const refusals of [1, 3]) test(`receiver no-write proof permits another attempt after ${refusals} refusals`, async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  const { recordScreenPaste } = require('../src/features/terminal/terminal-screen.ts');
  let requests = 0;
  window.agentrix.pasteTerminal = async (id, text, sessionId) => {
    requests++;
    if (requests <= refusals) {
      recordScreenPaste(id, sessionId, text, false);
      h.view.rows = ['Settings', 'Esc to close'];
      return { ok: true };
    }
    return paste(id, text, sessionId);
  };
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit('refused by receiver'); h.press('Enter');
  delete h.view.rows; h.render(); h.render(); await h.tick(0); h.render(); h.render();
  assert.deepEqual(h.written, []);
  for (let reply = 0; reply < refusals; reply++) {
    delete h.view.rows; h.render(); h.render(); await h.tick(0); h.render(); h.render();
  }
  await h.tick(400); await h.tick(700);
  assert.equal(requests, refusals + 1);
  assert.deepEqual(h.written.map(write => write.text), ['\r']); assert.deepEqual(outboxTexts(h), []);
});

test('a busy send survives output arriving during the paste IPC round trip', async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  const { receiveScreenPaste } = require('../src/features/terminal/terminal-screen.ts');
  let requests = 0;
  window.agentrix.pasteTerminal = async (id, text, sessionId) => {
    requests++;
    h.view.pending = true;
    receiveScreenPaste(id, sessionId, text, () => 'claude', () => { void paste(id, text, sessionId); }, h.frame, h.subscribe);
    return { ok: true };
  };
  h.edit('direct during output'); h.press('Enter'); await h.advance(0, false);
  assert.equal(requests, 1);
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []);
  h.render();
  assert.equal(outboxReason(h), 'Agentrix has not sent this message because it cannot yet confirm a safe terminal input.');
  const input = h.frame().rows;
  for (let redraw = 0; redraw < 24; redraw++) {
    h.view.rows = ['● Offline output probe · 8s', `  ⎿  $ node probe.cjs (3s · ${redraw + 10} lines)`, '     (ctrl+b to run in background)', ...input];
    h.parsed(false);
  }
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []);
  delete h.view.rows;
  await h.drain();
  assert.deepEqual(h.pasted.map(item => item.text), ['direct during output']);
  assert.deepEqual(h.written, []);
  await h.tick(400); await h.drain(); await h.tick(700);
  assert.deepEqual(h.view.records.map(record => record.text), ['direct during output']);
  assert.deepEqual(h.pasted.map(item => item.text), ['direct during output']); assert.deepEqual(outboxTexts(h), []);
  assert.equal(requests, 1, 'a redraw at the receiver must not require a fresh IPC round trip');
});

test('a permission prompt parsed while busy paste IPC waits gets no paste or Enter', async t => {
  const h = workingComposerHarness(t, 'claude');
  const { receiveScreenPaste } = require('../src/features/terminal/terminal-screen.ts');
  window.agentrix.pasteTerminal = async (id, text, sessionId) => {
    h.view.pending = true;
    receiveScreenPaste(id, sessionId, text, () => 'claude', () => h.pasted.push({ id, text }), h.frame, h.subscribe);
    return { ok: true };
  };
  h.edit('leave the permission dialog alone'); h.press('Enter'); await h.advance(0, false);
  h.view.rows = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'];
  h.view.pending = false;
  h.parsed(); await h.tick(400);
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []);
  assert.deepEqual(outboxTexts(h), ['leave the permission dialog alone']);
});

test('an ordinary held message drains when its hidden project returns to input', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit('send while away'); h.press('Enter');
  h.props.visible = false; h.render(); h.render(); delete h.view.rows;
  h.render(); h.render(); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.equal(h.popup(), undefined); assert.deepEqual(h.view.records.map(record => record.text), ['send while away']);
  assert.deepEqual(outboxTexts(h), []);
});

test('a held slash command waits for project visibility before opening its terminal', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit('/status'); h.press('Enter');
  h.props.visible = false; h.render(); h.render(); delete h.view.rows;
  h.render(); h.render(); await h.tick(0); assert.deepEqual(h.written, []); assert.equal(h.popup(), undefined);
  h.props.visible = true; h.render(); h.render(); await h.tick(0); assert.ok(h.popup());
});

for (const explicit of [false, true]) test(`a prompt remount ${explicit ? 'keeps explicit dismissal' : 'rearms an implicit closure'}`, t => {
  const h = workingComposerHarness(t, 'claude'); h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); assert.ok(h.popup());
  if (explicit) { h.popup().props.onClose(); h.render(); h.render(); }
  h.remount(); assert.equal(!!h.popup(), !explicit);
});

test('a session and screen epoch change opens the new prompt without an idle frame', t => {
  const h = workingComposerHarness(t, 'claude'); h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); assert.ok(h.popup());
  h.props.terminal.sessionId = 'next-session'; h.view.epoch = 2; h.render(); h.render(); assert.ok(h.popup());
  assert.equal(h.popup().props.sessionId, 'next-session');
});

for (const agent of ['claude', 'codex']) for (const pending of [false, true]) test(`registry input ends a dismissed episode before an identical prompt ${pending ? 'during pending output' : 'while the reader is unmounted'} (${agent})`, t => {
  const registry = require('../src/features/terminal/terminal-screen.ts');
  const h = workingComposerHarness(t, agent, { './terminal-screen': {
    useScreen: id => registry.readScreen(id), readScreen: registry.readScreen,
    subscribeParsed: registry.subscribeParsed, subscribeScreen: registry.subscribeScreen,
  } });
  window.setTimeout = setTimeout; window.clearTimeout = clearTimeout;
  let lines = composerRows(agent), parsed;
  const completions = [];
  const terminal = { get rows() { return lines.length; }, buffer: { active: { baseY: 0, getLine: index => ({ translateToString: () => lines[index] ?? '' }) } },
    onWriteParsed(fn) { parsed = fn; return { dispose() {} }; }, onResize() { return { dispose() {} }; },
    write(_text, done) { completions.push(done); },
  };
  const unregister = registry.registerScreen(h.props.terminal.id, terminal, 'session');
  t.after(() => { for (const complete of completions) complete(); unregister(); });
  const dialog = fs.readFileSync(path.join(__dirname, 'fixtures/screens', agent + '-permission.txt'), 'utf8').split(/\r?\n/);
  const draw = (rows, render = true) => { lines = rows; parsed(); if (render) { h.render(); h.render(); } };
  draw(dialog); assert.ok(h.popup()); h.popup().props.onClose(); h.render(); h.render(); assert.equal(h.popup(), undefined);
  const before = registry.readScreen(h.props.terminal.id).inputFrames?.[agent];
  if (pending) registry.writeScreen(h.props.terminal.id, 'output still queued');
  else h.unmount();
  draw(composerRows(agent), pending);
  if (pending) assert.equal(registry.readScreen(h.props.terminal.id).pending, true);
  draw(dialog, pending);
  if (!pending) h.remount();
  assert.ok(h.popup(), 'a parsed input in raw mode or under pending output separates the identical prompts');
  assert.ok(registry.readScreen(h.props.terminal.id).inputFrames[agent] > before);
});

for (const agent of ['claude', 'codex']) {
  test(agent + ': dialog messages queue FIFO and drain after the first idle frame without answering the dialog', async t => {
    const h = workingComposerHarness(t, agent);
    h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
    assert.ok(h.popup()); assert.equal(h.node.disabled, false);
    h.edit('first queued instruction'); h.press('Enter');
    h.edit('second queued instruction'); h.press('Enter');
    await h.tick(1000);
    assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
    assert.equal(elements(h.tree()).find(node => node.props.className === 'reading-outbox').props.children[1].props.children.length, 2);
    h.remount();
    assert.equal(elements(h.tree()).find(node => node.props.className === 'reading-outbox').props.children[1].props.children.length, 2, 'the outbox survives a raw/reading remount in the same session');
    h.edit('another draft stays here');
    delete h.view.rows; h.view.working = false; h.render(); h.render();
    assert.equal(h.popup(), undefined);
    for (let step = 0; step < 8; step++) await h.tick(800);
    assert.deepEqual(h.view.records.map(record => record.text), ['first queued instruction', 'second queued instruction']);
    assert.equal(h.node.value, 'another draft stays here');
    assert.equal(elements(h.tree()).some(node => node.props.className === 'reading-outbox'), false);
  });

  test(agent + ': terminal drafts mirror immediately and local edits survive conflicting terminal changes', t => {
    const h = workingComposerHarness(t, agent);
    h.view.draft = 'typed in terminal'; h.render(); h.render();
    assert.equal(h.node.value, 'typed in terminal');
    h.view.draft = 'terminal edit'; h.render(); h.render(); assert.equal(h.node.value, 'terminal edit');
    h.edit('local edit'); h.view.draft = 'conflicting terminal edit'; h.render(); h.render();
    assert.equal(h.node.value, 'local edit');
    assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
  });

  test(agent + ': remounting during an outbox send preserves uncertainty instead of replaying it', async t => {
    const h = workingComposerHarness(t, agent);
    h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
    h.edit('queued instruction'); h.press('Enter');
    delete h.view.rows; h.view.working = false; h.render(); h.render(); await h.tick(0);
    assert.equal(h.pasted.length, 1);
    const takeBack = elements(h.tree()).find(node => node.props.className === 'reading-outbox').props.children[1].props.children[0].props.children.at(-1).props.children;
    assert.equal(takeBack.props.disabled, true); takeBack.props.onClick(); h.render(); assert.equal(h.node.value, '');
    h.remount(); h.view.draft = ''; h.render();
    await h.tick(1000); await h.tick(30000);
    assert.equal(h.pasted.length, 1);
    assert.ok(elements(h.tree()).some(node => node.props.children === en['送达未确认，请在终端检查']));
  });

  test(agent + ': a dialog arriving after paste cancels the delayed Enter', async t => {
    const h = workingComposerHarness(t, agent);
    h.edit('ordinary instruction'); h.press('Enter'); await h.tick(0);
    assert.equal(h.pasted.length, 1);
    h.view.rows = ['Settings', 'Esc to close']; h.render(); await h.tick(1000);
    assert.equal(h.written.some(write => write.text === '\r'), false);
  });

  test(agent + ': a working fixture accepts typing, Shift+Enter and the Send button, and renders the CLI queue', async t => {
    const h = workingComposerHarness(t, agent);
    h.edit('first line');
    assert.equal(h.render().props.disabled, false);
    assert.match(h.render().props.placeholder, /Enter/);
    assert.equal(h.press('Enter', { shiftKey: true }).prevented, undefined);
    assert.deepEqual(h.pasted, []);
    h.edit('first line\nsecond line');
    const send = elements(h.tree()).find(element => element.props.className === 'icon-button reading-send');
    assert.equal(send.props.disabled, false); send.props.onClick(); await h.tick(0);
    assert.deepEqual(h.pasted.map(item => item.text), ['first line\nsecond line']);
    assert.equal(h.node.value, '');
    await h.tick(400);
    const card = elements(h.tree()).find(element => element.props.queued);
    assert.equal(card.props.prompts.length, 1); assert.equal(card.props.queued(card.props.prompts[0]), true);
    await h.tick(700); await h.tick(30000);
    assert.deepEqual(h.written.map(item => item.text), ['\r']);
    assert.equal(h.pasted.length, 1);
  });

  test(agent + ': working Stop and Esc interrupt, while the slash palette keeps Escape priority', async t => {
    const h = workingComposerHarness(t, agent);
    const stop = () => elements(h.tree()).find(element => element.props.title === en['中断（Esc）']);
    assert.equal(stop().props.disabled, false); stop().props.onClick();
    h.edit('keep editing'); h.press('Escape');
    assert.deepEqual(h.written.map(item => item.text), ['\x1b', '\x1b']);
    assert.equal(h.node.value, 'keep editing');
    assert.equal(h.written.length, 2);
    h.edit('/sta'); await h.tick(0);
    const palette = () => elements(h.tree()).find(element => element.props.role === 'listbox');
    assert.ok(palette()); h.press('Escape'); assert.equal(palette(), undefined); assert.equal(h.written.length, 2);
    h.edit('/sta'); elements(h.tree()).find(element => element.props.role === 'option').props.onClick(); h.render();
    assert.equal(h.node.value, '/status ');
    h.edit('/status'); h.press('Enter'); await h.tick(0);
    assert.equal(h.popup().props.command, '/status'); assert.equal(h.node.disabled, false); assert.equal(stop().props.disabled, true);
    const before = h.written.slice(); h.press('Escape'); h.press('Enter');
    assert.deepEqual(h.written, before, 'an open popup still owns the keys');
    h.popup().props.onClose(); h.render();
    assert.equal(h.node.disabled, false); assert.equal(stop().props.disabled, false);
  });

  test(agent + ': ↑ and ↓ walk the messages sent from the box and give back the draft that was not sent, and "/" still lists the commands', async t => {
    const h = workingComposerHarness(t, agent);
    for (const text of ['first note', 'second note']) { h.edit(text); h.press('Enter'); await h.tick(0); await h.tick(700); await h.tick(400); await h.tick(700); }
    assert.equal(h.node.value, '');
    h.edit('unsent draft');
    h.node.selectionStart = h.node.selectionEnd = 5; assert.notEqual(h.press('ArrowUp').prevented, true, 'not at the start: the caret moves');
    h.node.selectionStart = h.node.selectionEnd = 0; assert.equal(h.press('ArrowUp', { shiftKey: true }).prevented, undefined, 'a modifier keeps the arrow the box’s');
    assert.equal(h.press('ArrowUp').prevented, true); assert.equal(h.node.value, 'second note'); assert.equal(h.node.selectionStart, 0);
    h.press('ArrowUp'); assert.equal(h.node.value, 'first note'); h.press('ArrowUp'); assert.equal(h.node.value, 'first note');
    h.node.selectionStart = h.node.selectionEnd = 'first note'.length; h.press('ArrowDown'); assert.equal(h.node.value, 'second note');
    h.node.selectionStart = h.node.selectionEnd = 'second note'.length; h.press('ArrowDown'); assert.equal(h.node.value, 'unsent draft');
    h.node.selectionStart = h.node.selectionEnd = 'unsent draft'.length; assert.notEqual(h.press('ArrowDown').prevented, true, 'the walk is over');
    h.edit('/sta'); await h.tick(0); const listed = () => elements(h.tree()).some(element => element.props.role === 'listbox');
    assert.equal(listed(), true); h.edit('');
  });

  test(agent + ': working input enables the mention hook and quotes on the next ordinary message', async t => {
    let mention;
    const h = workingComposerHarness(t, agent, {
      './useMentions': { useMentions: options => { mention = options; return { open: false, keys: () => false }; } },
    });
    h.edit('@src'); assert.equal(mention.disabled, false);
    // The team list's clear shows the newest message (the hook's requests: tests/room-mentions.test.cjs).
    assert.equal(typeof mention.reveal, 'function'); assert.doesNotThrow(() => mention.reveal());
    mention.edit('@src/main.ts '); h.render(); assert.equal(h.node.value, '@src/main.ts ');
    const quote = elements(h.tree()).find(element => element.props.value?.quote).props.value.quote;
    assert.equal(quote.disabled, null); quote.pick(agent, 'earlier reply'); h.render();
    assert.equal(elements(h.tree()).find(element => element.type?.name === 'QuoteChip').props.quote.excerpt, 'earlier reply');
    h.edit('@src/main.ts please fix'); h.press('Enter'); await h.tick(0);
    assert.deepEqual(h.pasted.map(item => item.text), [`> **${agent}**：\n> earlier reply\n\n@src/main.ts please fix`], 'the quote names whose words it carries');
  });

  test(agent + ': @ a member goes to main’s room at once while the lead works, never to the terminal; a refusal brings back the words, the mark and the quote', async t => {
    let mention, answer = { ok: true, value: { messageId: 'm1', deliveries: [{ target: { seat: 'backend' }, runId: 'r-b', status: 'delivered' }] } };
    const h = workingComposerHarness(t, agent, { './useMentions': { useMentions: options => { mention = options; return { open: false, keys: () => false }; } } });
    const talks = [], errors = [], backend = { seat: 'backend', name: '后端', model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription' };
    // Its own terminal: the bubbles sent from a terminal's box outlive the view, and no other test's view is to show them.
    h.props.onError = message => errors.push(message); h.props.terminal.id = 'room-talk-' + agent; h.render();
    window.agentrix.room = { send: async (...args) => { talks.push(args); return answer; } };
    const marks = () => mention.targets.map(target => target.seat), { roomSent } = require('../src/features/reading/room-mentions.ts');
    mention.onTargets([backend]); h.render();
    assert.deepEqual(marks(), ['backend']); assert.deepEqual(elements(h.tree()).find(element => element.props.onRemove && element.props.targets)?.props.targets, [backend]);
    h.edit('check the API'); h.press('Enter'); await h.tick(0);
    assert.deepEqual(talks, [['project', h.props.terminal.id, { text: 'check the API', images: undefined, targets: [{ seat: 'backend' }] }]], 'sent at once while the lead works');
    assert.deepEqual([h.pasted, h.written, h.node.value, marks()], [[], [], '', []], 'nothing is typed into the lead’s terminal');
    assert.deepEqual(roomSent(h.props.terminal.id).map(message => [message.text, message.to]), [['check the API', ['后端']]], 'the bubble the room draws is kept');

    answer = { ok: false, error: 'room closed' };
    mention.onTargets([backend]); h.render();
    elements(h.tree()).find(element => element.props.value?.quote).props.value.quote.pick(agent, 'earlier reply'); h.render();
    h.edit('again'); h.press('Enter'); await h.tick(0);
    assert.equal(talks.at(-1)[2].text, `> **${agent}**：\n> earlier reply\n\nagain`, 'a member is told whose words the quote carries');
    assert.deepEqual([h.node.value, marks(), errors], ['again', ['backend'], ['room closed']]);
    assert.equal(elements(h.tree()).find(element => element.type?.name === 'QuoteChip').props.quote.excerpt, 'earlier reply');
    mention.onTargets([]); h.render(); h.edit('/status'); h.edit('to the lead'); h.press('Enter'); await h.tick(0);
    assert.deepEqual([talks.length, h.pasted.map(item => item.text)], [2, [`> **${agent}**：\n> earlier reply\n\nto the lead`]], 'without a mark it goes to the lead as before');
  });

  // One send to the lead and a role is one owner message: the lead's, with both marks; main's room records the role's copy as part of it (withLead),
  // so this window adds no second bubble of its own, and each of them gets the message once.
  test(agent + ': one send to the lead and a role is one message: the lead’s, with both marks; the room adds no second bubble and each gets it once', async t => {
    let mention;
    const h = workingComposerHarness(t, agent, { './useMentions': { useMentions: options => { mention = options; return { open: false, keys: () => false }; } } });
    const { roomSent } = require('../src/features/reading/room-mentions.ts'), talks = [], errors = [], person = (seat, name, extra) => ({ seat, name, model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription', ...extra });
    h.props.onError = message => errors.push(message); h.props.terminal.id = 'room-one-' + agent; h.render();
    window.agentrix.room = { send: async (...args) => { talks.push(args); return { ok: true, value: { messageId: 'm1', deliveries: [
      { target: { seat: 'test' }, runId: null, status: 'started' }] } }; } };
    mention.onTargets([person('lead', '总指挥', { lead: true }), person('test', '测试')]); h.render();
    h.edit('目前还有遗留问题吗'); h.press('Enter'); await h.tick(0); await h.tick(1000);
    assert.deepEqual(talks.map(args => args[2]), [{ text: '目前还有遗留问题吗', images: undefined, targets: [{ seat: 'test' }], withLead: true }], 'the role gets it once');
    assert.deepEqual([...new Set([...h.pasted.map(item => item.text), ...outboxTexts(h)])], ['@总指挥 @测试 目前还有遗留问题吗'], 'the lead gets it once, with both marks');
    assert.deepEqual([roomSent(h.props.terminal.id), errors], [[], []], 'no second bubble of the owner’s, nothing missed');
  });

  test(agent + ': @总指挥 goes the lead’s own way and never to main’s room; with a role it goes both ways at once', async t => {
    let mention, answer = { ok: true, value: { messageId: 'm2', deliveries: [{ target: { seat: 'backend' }, runId: 'r-b', status: 'delivered' }] } };
    const h = workingComposerHarness(t, agent, { './useMentions': { useMentions: options => { mention = options; return { open: false, keys: () => false }; } } });
    const talks = [], errors = [], person = (seat, name, extra) => ({ seat, name, model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription', ...extra });
    const lead = person('lead', '总指挥', { lead: true }), backend = person('backend', '后端');
    h.props.onError = message => errors.push(message); h.props.terminal.id = 'room-lead-' + agent; h.render();
    window.agentrix.room = { send: async (...args) => { talks.push(args); return answer; } };
    const marks = () => mention.targets.map(target => target.seat);
    mention.onTargets([lead]); h.render();
    assert.deepEqual(elements(h.tree()).find(element => element.props.onRemove && element.props.targets)?.props.targets, [lead], 'the lead’s mark is drawn');
    h.edit('to you'); h.press('Enter'); await h.tick(0);
    assert.deepEqual([talks, h.pasted.map(item => item.text), h.node.value, marks()], [[], ['@总指挥 to you'], '', []],
      'only the lead: typed into its terminal with its mark before the words, as the box showed it; the mark gone');

    answer = { ok: false, error: 'room closed' };
    mention.onTargets([lead, backend]); h.render();
    h.edit('both of you'); h.press('Enter'); await h.tick(0); await h.tick(1000);
    assert.deepEqual(talks.map(args => args[2]), [{ text: 'both of you', images: undefined, targets: [{ seat: 'backend' }], withLead: true }],
      'the room gets the role, never the lead');
    // Typed into the terminal, or waiting in its outbox (Claude's keeps it there until the CLI shows it received).
    assert.deepEqual([[...new Set([...h.pasted.map(item => item.text), ...outboxTexts(h)])], h.node.value, marks(), errors],
      [['@总指挥 to you', '@总指挥 @后端 both of you'], '', [], ['room closed']], 'the lead took it, so nothing comes back to the box; the refusal is said');
  });

  for (const retain of [false, true]) test(`${agent}: a queued message with ${retain ? 'retained' : 'cleared'} CLI input never retries automatically and survives the next idle send`, async t => {
    const h = workingComposerHarness(t, agent); h.view.retain = retain;
    const errors = []; h.props.onError = error => errors.push(error);
    h.edit('queued message'); h.press('Enter'); await h.tick(0); await h.tick(400);
    assert.equal(h.view.draft, retain ? 'queued message' : '');
    h.view.working = false; h.render(); await h.tick(700); await h.tick(30000);
    assert.deepEqual(h.written.map(item => item.text), ['\r']); assert.equal(h.pasted.length, 1);
    h.view.retain = false;
    h.edit('next message'); h.press('Enter'); await h.tick(0);
    if (retain) {
      await h.tick(30000);
      assert.deepEqual(h.written.map(item => item.text), ['\r']);
      assert.deepEqual(h.pasted.map(item => item.text), ['queued message']);
      assert.equal(h.view.draft, 'queued message'); assert.equal(h.node.value, '');
      assert.deepEqual(outboxTexts(h), ['next message'], 'the next message waits behind the retained input');
      if (agent === 'codex') assert.deepEqual(Object.keys(leftoverNotice(h).actions), [en['清空它，再发送新消息']]);
      h.view.draft = ''; await h.tick(0); await h.tick(400); await h.tick(700);
      assert.deepEqual(h.view.records.map(record => record.text), ['queued message', 'next message']);
      assert.deepEqual(h.pasted.map(item => item.text), ['queued message', 'next message']);
      assert.equal(h.popup(), undefined); assert.deepEqual(errors, []); return;
    }
    assert.equal(h.written.filter(item => item.text === '\r').length, 1);
    await h.tick(700); await h.tick(400); await h.tick(700);
    assert.deepEqual(h.pasted.map(item => item.text), ['queued message', 'next message']);
    assert.equal(h.written.filter(item => item.text === '\r').length, 2);
    assert.equal(h.written.some(item => item.text === '\x15'), false);
  });

  test(agent + ': a busy agent takes a message at once, as its terminal does, while its frame is still parsing', async t => {
    const h = workingComposerHarness(t, agent);
    h.view.pending = true; h.render();
    assert.equal(h.render().props.placeholder.includes(en['等待终端输入就绪后发送']), false);
    h.edit('sent while it works'); h.press('Enter'); await h.tick(0);
    assert.deepEqual(h.pasted, [], 'no write before xterm has parsed the frame');
    h.view.pending = false; await h.tick(50); await h.tick(0);
    assert.deepEqual(h.pasted.map(item => item.text), ['sent while it works']);
    await h.tick(400); await h.tick(700);
    assert.deepEqual(h.written.map(item => item.text), ['\r']);
    assert.deepEqual(outboxTexts(h), []); assert.equal(h.node.value, '');
    assert.deepEqual(h.view.records.map(record => [record.text, record.queued]), [['sent while it works', true]]);
  });

  test(agent + ': a choice holds a message the busy agent would otherwise take', async t => {
    const h = workingComposerHarness(t, agent);
    h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
    h.edit('after the choice'); h.press('Enter'); await h.tick(1000);
    assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []);
    assert.deepEqual(outboxTexts(h), ['after the choice']);
  });

  test(agent + ': an input still parsing after the paste stays unconfirmed until a safe input is visible', async t => {
    const h = workingComposerHarness(t, agent);
    h.edit('maybe delivered'); h.press('Enter'); await h.tick(0);
    assert.equal(h.pasted.length, 1);
    h.view.pending = true; await h.tick(400);
    for (let step = 0; step < 50; step++) await h.tick(50);
    assert.deepEqual(h.written, [], 'no Enter without a parsed input');
    h.view.pending = false; await h.tick(700); await h.tick(30000);
    assert.equal(h.pasted.length, 1);
    if (agent === 'claude') {
      assert.deepEqual(h.written.map(write => write.text), ['\r']);
      assert.deepEqual(h.view.records.map(record => record.text), ['maybe delivered']);
      assert.equal(h.node.value, '');
    } else {
      assert.deepEqual(h.written, []);
      assert.equal(h.node.value, 'maybe delivered');
    }
  });

  test(agent + ': busy input without a receipt never retries Enter or safety-net resends', async t => {
    const h = workingComposerHarness(t, agent); h.view.accept = false;
    h.edit('not acknowledged yet'); h.press('Enter'); await h.tick(0); await h.tick(400);
    await h.tick(700); await h.tick(30000);
    assert.deepEqual(h.written.map(item => item.text), ['\r']); assert.equal(h.pasted.length, 1);
  });
}

test('a staged message queues during a long tool call despite continuous redraws', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
  h.edit('send during SendMessage'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['send during SendMessage']);
  h.popup()?.props.onClose(); delete h.view.rows;
  h.view.pending = true; h.view.parsed = true; h.render(); h.parsed();
  await h.tick(0); assert.equal(h.pasted.length, 0, 'admission does not authorize a paste over pending bytes');
  await h.drain(); await h.tick(400); await h.drain(); await h.tick(700);
  for (let i = 0; i < 160; i++) await h.tick(100);
  assert.equal(h.view.working, true);
  assert.deepEqual(h.view.records.map(record => [record.text, record.queued]), [['send during SendMessage', true]]);
  assert.equal(h.pasted.length, 1); assert.deepEqual(outboxTexts(h), []);
});

test('a dialog arriving before paste or Enter prevents that write', async t => {
  for (const stage of ['paste', 'Enter']) await t.test('menu before ' + stage, async t => {
    const h = workingComposerHarness(t, 'claude');
    const menu = () => { h.view.rows = ['Settings', 'Esc to close']; };
    if (stage === 'paste') {
      h.view.draft = 'terminal draft'; h.render(); h.render();
      const write = window.agentrix.writeTerminal;
      window.agentrix.writeTerminal = (id, text) => { write(id, text); if (text === '\x15') menu(); };
    }
    h.edit('ordinary instruction'); h.press('Enter'); await h.advance(0);
    if (stage === 'Enter') menu();
    for (let i = 0; i < 12; i++) await h.advance(80, false);
    assert.equal(h.written.some(write => write.text === '\r'), false);
    assert.equal(h.pasted.length, stage === 'paste' ? 0 : 1);
  });
  for (const stage of ['paste', 'Enter']) await t.test(stage, async t => {
    const h = workingComposerHarness(t, 'claude');
    const wait = () => { h.props.terminal.cliState = { sessionId: 'session', revision: 2, state: 'waiting', updatedAt: Date.now(), message: 'Approve tool' }; };
    if (stage === 'paste') {
      h.view.draft = 'terminal draft'; h.render(); h.render();
      const write = window.agentrix.writeTerminal;
      window.agentrix.writeTerminal = (id, text) => { write(id, text); if (text === '\x15') wait(); };
    }
    h.edit('ordinary instruction'); h.press('Enter'); await h.advance(0);
    if (stage === 'Enter') { assert.equal(h.pasted.length, 1); wait(); }
    for (let i = 0; i < 12; i++) await h.advance(80, false);
    assert.equal(h.written.some(write => write.text === '\r'), false, 'host waiting is rechecked without a React render');
    assert.equal(h.pasted.length, stage === 'paste' ? 0 : 1);
  });
  for (const stage of ['paste', 'Enter']) await t.test('terminal epoch before ' + stage, async t => {
    const h = workingComposerHarness(t, 'claude');
    if (stage === 'paste') {
      h.view.draft = 'terminal draft'; h.render(); h.render();
      const write = window.agentrix.writeTerminal;
      window.agentrix.writeTerminal = (id, text) => { write(id, text); if (text === '\x15') h.view.epoch = 2; };
    }
    h.edit('original terminal only'); h.press('Enter'); await h.advance(0);
    if (stage === 'Enter') { assert.equal(h.pasted.length, 1); h.view.epoch = 2; }
    for (let i = 0; i < 12; i++) await h.advance(80, false);
    assert.equal(h.written.some(write => write.text === '\r'), false);
    assert.equal(h.pasted.length, stage === 'paste' ? 0 : 1);
  });
});

const outboxReason = h => elements(h.tree()).find(node => node.props.className === 'reading-outbox')?.props.children[0].props.children;
test('queued unparsed dialog bytes block Enter and retries until a drained parse', async t => {
  for (const stage of ['Enter', 'retry']) await t.test(stage, async t => {
    const h = workingComposerHarness(t, 'claude');
    h.view.accept = false;
    if (stage === 'retry') h.view.working = false;
    h.edit('do not answer a dialog'); h.press('Enter'); await h.tick(0);
    if (stage === 'retry') await h.tick(400);
    const before = h.written.length;
    h.view.pending = true;
    h.view.rows = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'];
    await h.advance(stage === 'Enter' ? 400 : 700, false);
    assert.deepEqual(h.written.slice(before), [], 'the last parsed input is stale once newer bytes arrive');
    for (let i = 0; i < 5; i++) await h.advance(500, false);
    assert.deepEqual(h.written.slice(before), [], 'a bounded wait never authorizes the stale input');
    assert.equal(h.pasted.length, 1);
    h.view.pending = false; h.parsed(false); await h.advance(0);
    assert.deepEqual(h.written.slice(before), [], 'the completed dialog also gets no Enter');
  });
});

test('pending output blocks Ctrl+U and paste even after admission', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.draft = 'terminal draft'; h.render(); h.render();
  h.view.pending = true;
  h.view.rows = ['Settings', 'Esc to close'];
  h.edit('new message'); h.press('Enter'); await h.advance(0, false);
  assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
  await h.advance(2000, false);
  assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
  h.view.pending = false; h.parsed(false); await h.advance(0, false);
  assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
});

test('parse admission advances a staged message without a UI notification', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['streaming output']; h.render(); await h.tick(600);
  h.edit('admit on the parse channel'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['admit on the parse channel']);
  delete h.view.rows; h.view.pending = true; h.parsed(false);
  await h.advance(0, false); assert.equal(h.pasted.length, 0);
  await h.drain(); assert.equal(h.pasted.length, 1, 'the raw parse channel advances despite the stale UI frame');
  await h.tick(400); await h.drain(); h.render(); await h.tick(700);
  assert.deepEqual(h.view.records.map(record => [record.text, record.queued]), [['admit on the parse channel', true]]);
  assert.deepEqual(outboxTexts(h), []);
});

test('an automatic outbox send shows sending until uncertainty is known', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
  h.edit('one send'); h.press('Enter'); await h.tick(0);
  h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0);
  assert.equal(h.pasted.length, 1);
  assert.equal(outboxReason(h), en['发送中']);
  h.view.pending = true;
  await h.tick(400); for (let i = 0; i < 5; i++) await h.tick(500);
  assert.equal(outboxReason(h), 'Delivery is not confirmed. Check the terminal before sending this message again.');
  assert.equal(h.pasted.length, 1);
});

test('a retry drain timeout keeps the sent echo available for a receipt', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.accept = false; h.view.working = false;
  h.edit('uncertain retry'); h.press('Enter'); await h.tick(0); await h.tick(400);
  h.view.pending = true; await h.advance(700, false); await h.advance(500, false); h.render();
  assert.deepEqual(outboxTexts(h), []);
  const cards = () => elements(h.tree()).find(node => node.props.queued).props;
  assert.ok(cards().prompts.some(prompt => prompt.text === 'uncertain retry'));
  h.view.pending = false; h.view.draft = '';
  h.view.records = [...h.view.records, { id: 'late-receipt', role: 'user', text: 'uncertain retry', at: Date.now() }]; h.render();
  assert.equal(cards().prompts.some(prompt => prompt.text === 'uncertain retry'), false);
  assert.equal(h.pasted.length, 1);
});

test('claude: a missing receipt after Enter does not replay an earlier send at idle', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.working = false; h.view.accept = false;
  h.edit('one attempt'); h.press('Enter'); await h.tick(0); await h.tick(400);
  h.view.draft = ''; await h.tick(700);
  for (let step = 0; step < 5; step++) await h.tick(10000);
  assert.deepEqual(h.pasted.map(item => item.text), ['one attempt']);
  assert.deepEqual(h.written.map(item => item.text), ['\r']);
  const cards = elements(h.tree()).find(node => node.props.queued).props;
  assert.equal(cards.undelivered(cards.prompts[0]), true);
});

test('a slow receipt after Enter and a dialog releases the send and later outbox messages', async t => {
  const h = workingComposerHarness(t, 'claude'), first = 'slow receipt', second = 'later message';
  h.view.accept = false;
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
  h.edit(first); h.press('Enter'); await h.tick(0);
  h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0); await h.tick(400);
  assert.deepEqual(h.written.map(write => write.text), ['\r']);
  h.view.draft = ''; h.view.pending = true; await h.advance(700, false);
  h.view.rows = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'];
  h.view.pending = false; h.parsed(false); await h.advance(0, false); h.render(); h.render();
  const cards = () => elements(h.tree()).find(node => node.props.queued).props;
  assert.ok(cards().prompts.some(prompt => prompt.text === first), 'Enter was written, so the pending echo remains reconcilable');
  h.edit(second); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), [second]);
  const receipt = { id: 'late-queued', role: 'user', text: first, at: Date.now(), queued: true };
  h.view.records = [...h.view.records, receipt]; h.render(); h.render();
  assert.deepEqual(outboxTexts(h), [second]);
  assert.ok(cards().prompts.some(prompt => prompt.text === first && cards().queued(prompt)));
  h.view.records = [{ ...receipt, queued: false }]; h.render();
  assert.equal(cards().prompts.some(prompt => prompt.text === first), false);
  h.popup()?.props.onClose(); delete h.view.rows; h.view.accept = true; h.render(); h.render();
  await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(paste => paste.text), [first, second]);
  assert.deepEqual(outboxTexts(h), []);
});

test('a fresh queue or user record clears an uncertain head even while delivery is blocked', async t => {
  for (const queued of [true, false]) await t.test(queued ? 'queue' : 'user', async t => {
    const h = workingComposerHarness(t, 'claude'), text = 'same words again';
    h.view.records.push({ id: 'older-receipt', role: 'user', text, at: Date.now() - 10000 });
    h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit(text); h.press('Enter'); await h.tick(0);
    h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0);
    assert.equal(h.pasted.length, 1);
    h.remount(); h.props.active = false; h.view.rows = ['Settings', 'Esc to close']; h.render();
    assert.deepEqual(outboxTexts(h), [text], 'an older identical receipt cannot acknowledge this attempt');
    h.view.records = [...h.view.records, { id: 'cancelled', role: 'user', text, at: Date.now(), queued: true, cancelled: true }]; h.render();
    assert.deepEqual(outboxTexts(h), [text]);
    h.view.records = [...h.view.records, { id: 'fresh', role: 'user', text, at: Date.now(), queued }]; h.render(); h.render();
    assert.deepEqual(outboxTexts(h), [], 'receipt reconciliation is independent of readiness and active view');
    await h.tick(10000); assert.equal(h.pasted.length, 1);
  });
});

test('a paste without Enter stays uncertain until a fresh receipt arrives', async t => {
  const h = workingComposerHarness(t, 'claude'), text = 'pasted but not entered';
  h.view.records.push({ id: 'older-receipt', role: 'user', text, at: Date.now() - 10000 });
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit(text); h.press('Enter'); await h.tick(0);
  h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0);
  h.view.pending = true; await h.tick(400); for (let i = 0; i < 5; i++) await h.tick(500);
  h.view.pending = false; h.view.draft = ''; h.view.working = false; h.render();
  await h.tick(30000); await h.tick(30000);
  assert.deepEqual(h.written, []); assert.equal(h.pasted.length, 1);
  assert.deepEqual(outboxTexts(h), [text]);
  assert.equal(outboxReason(h), 'Delivery is not confirmed. Check the terminal before sending this message again.');
  h.view.records = [...h.view.records, { id: 'confirmed-later', role: 'user', text, at: Date.now(), queued: true }]; h.render(); h.render();
  assert.deepEqual(outboxTexts(h), [], 'a later CLI receipt resolves the uncertainty without another paste');
  assert.equal(h.pasted.length, 1);
});

test('an earlier history record without a timestamp cannot clear an uncertain outbox message', async t => {
  const h = workingComposerHarness(t, 'claude'), text = '继续';
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit(text); h.press('Enter'); await h.tick(0);
  h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0);
  h.remount(); h.props.active = false; h.render();
  assert.deepEqual(outboxTexts(h), [text]);
  h.view.records = [{ id: 'earlier-page', role: 'user', text }]; h.render(); h.render();
  assert.deepEqual(outboxTexts(h), [text], 'loading old untimestamped history is not a delivery receipt');
  h.view.records = [...h.view.records, { id: 'live-receipt', role: 'user', text, receivedAt: Date.now(), queued: true }]; h.render(); h.render();
  assert.deepEqual(outboxTexts(h), []);
  assert.equal(h.pasted.length, 1);
});

test('a late receipt for a direct send cannot clear an identical outbox send', async t => {
  for (const queued of [true, false]) await t.test(queued ? 'queue' : 'user', async t => {
    const h = workingComposerHarness(t, 'claude'), text = 'same instruction';
    h.view.accept = false;
    h.edit(text); h.press('Enter'); await h.tick(0); await h.tick(400);
    h.view.draft = ''; await h.tick(700);
    assert.deepEqual(h.written.map(write => write.text), ['\r']);
    h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit(text); h.press('Enter'); await h.tick(0);
    h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0);
    assert.equal(h.pasted.length, 2);
    h.props.active = false; h.remount(); h.render();
    const receipt = { id: 'first-send', role: 'user', text, at: Date.now(), queued };
    h.view.records = [receipt]; h.render(); h.render();
    assert.deepEqual(outboxTexts(h), [text], 'one receipt belongs to the earlier pending echo');
    h.view.records = [{ ...receipt, queued: false }]; h.render(); h.render();
    h.remount(); h.props.active = false; h.render();
    assert.deepEqual(outboxTexts(h), [text], 'the first receipt stays consumed across snapshots and remounts');
    h.view.records = [...h.view.records, { id: 'second-send', role: 'user', text, at: Date.now(), queued: true }]; h.render(); h.render();
    assert.deepEqual(outboxTexts(h), []);
    assert.equal(h.pasted.length, 2);
    assert.deepEqual(h.written.map(write => write.text), ['\r']);
  });
});

test('automatic outbox attempts show no echo until the paste happens', async t => {
  const h = workingComposerHarness(t, 'claude'), text = 'wait through heavy output';
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit(text); h.press('Enter'); await h.tick(0);
  h.popup()?.props.onClose(); delete h.view.rows; h.view.pending = true; h.view.parsed = true; h.parsed(); h.render(); await h.tick(0);
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.deepEqual(h.echoed, [], 'an admitted send waiting for pending output has not pasted anything');
    assert.deepEqual(h.pasted, []);
    for (let step = 0; step < 5; step++) await h.tick(500);
    await h.tick(0);
  }
  const paste = window.agentrix.pasteTerminal; let finishPaste;
  window.agentrix.pasteTerminal = (...args) => new Promise(resolve => { finishPaste = () => { void paste(...args).then(resolve); }; });
  h.view.pending = false; h.parsed(); await h.tick(0);
  assert.equal(typeof finishPaste, 'function');
  assert.deepEqual(h.echoed, [], 'the paste IPC round trip has not completed');
  finishPaste(); await h.tick(0);
  assert.deepEqual(h.pasted.map(paste => paste.text), [text]);
  assert.deepEqual(h.echoed.map(prompt => prompt.text), [text]);
  await h.tick(400); await h.tick(700);
  assert.deepEqual(outboxTexts(h), []);
});

test('a reported host wait and an owner terminal popup have their own reasons', async t => {
  await t.test('reported wait', async t => {
    const h = workingComposerHarness(t, 'claude');
    h.props.terminal.cliState = { sessionId: 'session', revision: 3, state: 'waiting', updatedAt: Date.now() };
    h.render(); h.render(); h.edit('waiting'); h.press('Enter'); await h.tick(0);
    assert.equal(outboxReason(h), 'Claude Code reported it is waiting for an answer; answer in the terminal first.');
  });
  await t.test('owner popup', async t => {
    const h = workingComposerHarness(t, 'claude');
    h.command('/status'); await h.tick(0); await h.tick(60); await h.tick(150);
    h.edit('after the popup'); h.press('Enter'); await h.tick(0);
    assert.equal(outboxReason(h), 'The terminal popup is open. Finish or close it before sending this message.');
  });
});

test('turn end retains uncertain delivery without another paste', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
  h.edit('uncertain message'); h.press('Enter'); await h.tick(0);
  h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0);
  assert.equal(h.pasted.length, 1);
  h.view.pending = true; await h.tick(400);
  for (let i = 0; i < 50; i++) await h.tick(50);
  // No exact unsent words remain: an empty input after an accepted paste is still ambiguous.
  h.view.draft = ''; h.view.pending = false; h.view.working = false; h.render(); h.render();
  for (let i = 0; i < 8; i++) await h.tick(10000);
  assert.equal(h.pasted.length, 1); assert.deepEqual(h.written, []);
  assert.deepEqual(outboxTexts(h), ['uncertain message']);
  assert.equal(outboxReason(h), 'Delivery is not confirmed. Check the terminal before sending this message again.');
});

test('the outbox says why it waits', async t => {
  for (const [reason, rows, sentence] of [
    ['cli_not_ready', ['ordinary output'], 'Agentrix has not sent this message because it cannot yet confirm a safe terminal input.'],
    ['waiting_permission', ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'], 'Claude Code is waiting for your permission. Answer in the terminal before this message can be sent.'],
    ['waiting_question', fs.readFileSync(path.join(__dirname, 'fixtures/screens/claude-investigation-single.txt'), 'utf8').split(/\r?\n/), 'Claude Code is waiting for your answer. Answer the question in the terminal first.'],
    ['menu_open', ['Settings', 'Esc to close'], 'A terminal menu is open. Close it before this message can be sent.'],
    ['input_has_draft', null, 'The terminal contains an unsent draft. Send or clear that draft first.'],
  ]) await t.test(reason, async t => {
    const h = workingComposerHarness(t, 'claude');
    h.view.rows = rows ?? ['Settings', 'Esc to close']; h.render(); h.render(); await h.tick(600);
    h.edit('waiting message'); h.press('Enter'); await h.tick(0);
    if (reason === 'input_has_draft') { h.popup()?.props.onClose(); delete h.view.rows; h.view.draft = 'other words'; h.render(); h.render(); }
    assert.equal(outboxReason(h), sentence);
    assert.ok(elements(h.tree()).some(node => node.type === 'button' && node.props.children === en['取回']));
  });
  await t.test('a role notice Agentrix is sending is no draft of the owner’s, and the message goes once it is sent', async t => {
    const h = workingComposerHarness(t, 'claude');
    h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); await h.tick(600);
    h.edit('waiting message'); h.press('Enter'); await h.tick(0);
    h.props.terminal.cliState = { sessionId: 'session', revision: 5, state: 'working', updatedAt: Date.now(), noticeSending: true };
    h.popup()?.props.onClose(); delete h.view.rows; h.view.draft = '[Pasted text #1 +16 lines]'; h.render(); h.render();
    assert.equal(outboxReason(h), 'Agentrix has not sent this message because it cannot yet confirm a safe terminal input.');
    assert.deepEqual(h.pasted, [], 'nothing is pasted over the notice');
    // Main sends the notice by itself; its draft leaves the input and the owner's message goes alone.
    h.props.terminal.cliState = { sessionId: 'session', revision: 6, state: 'working', updatedAt: Date.now() };
    h.view.draft = ''; h.render(); h.render(); await h.tick(0);
    assert.deepEqual(h.pasted.map(paste => paste.text), ['waiting message']);
  });
  await t.test('queued_behind_turn', async t => {
    const h = workingComposerHarness(t, 'claude');
    h.edit('queued message'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
    const pending = elements(h.tree()).find(node => node.props.queued);
    const { PendingPromptEntries } = loadUI('features/reading/PendingPromptEntries.tsx', { dompurify: { default: () => ({ sanitize: html => html }) } });
    const html = renderToStaticMarkup(React.createElement(PendingPromptEntries, pending.props));
    assert.match(html, /Delivered: it reads this after the current work\./);
    assert.doesNotMatch(html, /Claude Code/, 'the conversation names no CLI');
  });
  await t.test('receipt_missing', async t => {
    const h = workingComposerHarness(t, 'claude');
    h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render(); h.edit('unknown delivery'); h.press('Enter');
    h.popup()?.props.onClose(); delete h.view.rows; h.render(); h.render(); await h.tick(0);
    h.remount(); await h.tick(1000);
    assert.equal(outboxReason(h), 'Delivery is not confirmed. Check the terminal before sending this message again.');
  });
});

for (const removal of ['stale', 'popAll', 'remove', 'history-only', 'history-remount']) for (const dropped of [0, 1, 4]) test(`claude: Esc restores a queued input before the next send (${removal}, ${dropped} dropped Enters)`, async t => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const log = new ConversationLog(), accepted = [], first = 'RESTORED_MESSAGE', next = 'NEXT_MESSAGE';
  const h = workingComposerHarness(t, 'claude');
  Object.defineProperty(h.view, 'records', { get: () => log.list });
  let remaining = dropped, sequence = 0;
  window.agentrix.writeTerminal = (id, text) => {
    h.written.push({ id, text });
    if (text === '\x15') h.view.draft = '';
    if (text === '\x1b') {
      h.view.working = false; h.view.draft = first;
      if (removal !== 'stale') claudeConversation(log, { type: 'queue-operation', operation: removal === 'remove' ? 'remove' : 'popAll',
        timestamp: new Date(Date.now()).toISOString(), ...(removal === 'remove' ? { content: first, reason: 'cleared_on_cancel' } : {}) });
    }
    if (text !== '\r' || !h.view.draft) return;
    if (!h.view.working && remaining) { remaining--; return; }
    const content = h.view.draft, timestamp = new Date(Date.now()).toISOString();
    accepted.push(content);
    claudeConversation(log, h.view.working
      ? { type: 'queue-operation', operation: 'enqueue', uuid: 'queue-' + ++sequence, timestamp, content }
      : { type: 'user', uuid: 'user-' + ++sequence, timestamp, message: { content } });
    h.view.draft = ''; h.view.working = true;
  };
  h.edit(first); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(accepted, [first]);
  assert.deepEqual(log.list.filter(entry => entry.queued).map(entry => entry.text), [first]);
  h.press('Escape');
  if (removal.startsWith('history-')) { for (const entry of [...log.list]) log.drop(entry.id); h.render(); }
  if (removal === 'history-remount') h.remount();
  // Reuse the captured Claude input box and footer, with the queued words returned to its editable row.
  assert.equal(h.view.draft, first); assert.equal(h.node.disabled, false);
  const queued = () => elements(h.tree()).find(element => element.props.queued);
  assert.equal(queued().props.prompts.length, removal === 'stale' ? 1 : 0, 'cancellation retires the old card and its echo');
  await h.tick(3000);
  h.edit(next); h.press('Enter'); await h.tick(0);
  for (let attempt = 0; attempt < 5; attempt++) await h.tick(700);
  assert.equal(h.written.some(item => item.text === '\x15'), false, 'the returned queued input must never be cleared');
  if (removal === 'stale' || removal.startsWith('history-')) {
    assert.deepEqual(accepted, [first], 'the screen alone cannot prove Claude cancelled the queued copy');
    assert.equal(h.view.draft, first);
    assert.deepEqual(outboxTexts(h), [next]);
    remaining = 0; h.view.draft = ''; await h.tick(0); await h.tick(400); await h.tick(700);
    assert.deepEqual(accepted, [first, next]);
    return;
  }
  if (dropped === 4) {
    assert.deepEqual(accepted, [first]); assert.equal(h.view.draft, first); assert.deepEqual(outboxTexts(h), [next]);
    assert.deepEqual(h.pasted.map(item => item.text), [first], 'do not paste the next message over an unaccepted returned draft');
    assert.deepEqual(queued().props.prompts.map(prompt => prompt.text), removal === 'stale' ? [first] : [], 'the next message has no false sent card');
  } else {
    assert.deepEqual(accepted, [first, first, next], 'submit the restored message before queueing the next one');
    assert.equal(log.list.filter(entry => entry.role === 'user' && !entry.queued && entry.text === first).length, 1);
    assert.deepEqual(queued().props.prompts.map(prompt => prompt.text), [next]);
    assert.equal(queued().props.queued(queued().props.prompts[0]), true, 'only the next message remains queued');
  }
});

test('codex: a delivered receipt with retained input never causes another Enter or clears either draft', async t => {
  const h = workingComposerHarness(t, 'codex'), errors = [];
  h.view.retain = true;
  h.props.onError = error => errors.push(error);
  h.edit('already delivered'); h.press('Enter'); await h.tick(0); await h.tick(400);
  h.view.working = false; h.view.records[0].queued = false; h.render();
  await h.tick(700); await h.tick(30000);
  assert.deepEqual(h.written.map(item => item.text), ['\r'], 'a delivery receipt also stops delayed Enter retries');
  const quote = elements(h.tree()).find(element => element.props.value?.quote).props.value.quote;
  quote.pick('Codex', 'keep this quote'); h.render();
  h.edit('next message'); h.press('Enter'); await h.tick(0); await h.tick(30000);
  assert.deepEqual(h.written.map(item => item.text), ['\r']);
  assert.deepEqual(h.pasted.map(item => item.text), ['already delivered']);
  assert.equal(h.view.draft, 'already delivered'); assert.equal(h.node.value, '');
  assert.deepEqual(outboxTexts(h), ['> **Codex**：\n> keep this quote\n\nnext message'], 'the waiting message carries its quote');
  assert.equal(elements(h.tree()).some(element => element.type?.name === 'QuoteChip'), false);
  assert.equal(h.popup(), undefined); assert.deepEqual(errors, []);
  assert.equal(elements(h.tree()).find(element => element.props.queued).props.prompts.length, 0);
  const notice = leftoverNotice(h);
  assert.equal(notice.title, en['终端输入框里留着已发送的文字']);
  assert.equal(notice.text, 'already delivered'); assert.deepEqual(Object.keys(notice.actions), [en['清空它，再发送新消息']]);
  notice.actions[en['清空它，再发送新消息']].onClick(); await h.tick(80); h.render(); await h.tick(0);
  for (let step = 0; step < 4; step++) await h.tick(700);
  assert.deepEqual(h.written.map(item => item.text), ['\r', '\x15', '\r'], 'only the clear and the waiting message are written');
  assert.deepEqual(h.pasted.map(item => item.text), ['already delivered', '> **Codex**：\n> keep this quote\n\nnext message']);
  assert.deepEqual(outboxTexts(h), []); assert.equal(leftoverNotice(h), undefined);
});

for (const change of ['session', 'thread']) test('own send history does not cross a different ' + change, async t => {
  const h = workingComposerHarness(t, 'claude');
  h.props.terminal.readingHistory = { key: 'old', agent: 'claude', threadId: 'old' }; h.render();
  h.edit('old message'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
  h.view.records[0].cancelled = true; h.render();
  h.view.records.length = 0; h.view.working = false; h.view.draft = 'old message';
  if (change === 'session') h.props.terminal.sessionId = 'different-session';
  else h.props.terminal.readingHistory = { key: 'new', agent: 'claude', threadId: 'new' };
  h.render(); h.render();
  h.edit('new message'); h.press('Enter'); await h.tick(80);
  assert.equal(h.written.filter(item => item.text === '\r').length, 1, 'never submit a prior session or thread through the history recovery path');
  assert.deepEqual(h.pasted.map(item => item.text), ['old message', 'new message']);
});

test('codex: a pasted picture leaves a previously delivered input alone and waits in the box', async t => {
  const h = workingComposerHarness(t, 'codex');
  h.view.draft = 'already delivered'; h.view.records.push({ id: 'delivered', role: 'user', text: h.view.draft, at: Date.now() });
  window.agentrix.saveImage = async () => ({ ok: true, value: '/profile/attachments/shot.png' });
  h.edit('next message');
  const file = { size: 1, arrayBuffer: async () => new ArrayBuffer(1) };
  h.render().props.onPaste({ preventDefault() {}, clipboardData: { getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
  await h.tick(0);
  assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
  assert.equal(h.view.draft, 'already delivered'); assert.equal(h.node.value, 'next message');
  assert.equal(h.popup(), undefined);
  assert.ok(elements(h.tree()).some(element => element.props.className === 'reading-attachments'));
});

test('dictation ended with Enter inserts at the caret and sends nothing; the pictures stay and go with the owner’s own Enter', async t => {
  const h = imageComposerHarness(t, 'codex');
  h.edit('before replace after'); h.node.setSelectionRange(7, 14);
  await h.paste(1);
  h.dictate('spoken');
  assert.equal(h.node.value, 'before spoken after');
  assert.equal(document.activeElement, h.node);
  assert.equal(h.node.selectionStart, 13); assert.equal(h.node.selectionEnd, 13);
  await h.tick(2000);
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.echoed, []); assert.equal(h.node.value, 'before spoken after');
  h.press('Enter'); await h.settle();
  assert.deepEqual(h.pasted.map(item => item.text), [h.picturePath(1), 'before spoken after']);
  assert.deepEqual(h.echoed, [{ text: 'before spoken after', images: ['data:image/png;base64,1'] }]);
  assert.deepEqual(h.received.images, [1]);
  assert.equal(h.node.value, '');
});

test('dictation while the agent works or a confirmation waits inserts the words and queues nothing', async t => {
  for (const waiting of ['working', 'confirmation']) await t.test(waiting, async t => {
    const h = dictationHarness(t);
    if (waiting === 'working') h.props.terminal.codexActivity = 'working'; else h.screen.choice = fakeChoice();
    h.render(); h.dictate('wait');
    await h.tick(2000);
    assert.deepEqual(h.pasted, [], waiting); assert.deepEqual(h.written, [], waiting);
    assert.equal(h.node.value, 'wait', waiting);
    assert.equal(elements(h.tree()).some(node => node.props.className === 'reading-outbox'), false, waiting);
  });
});

test('dictation inserts at the end and focuses the box when it had no focus', async t => {
  const h = dictationHarness(t); document.activeElement = null;
  h.dictate('insert only');
  assert.equal(h.node.value, 'insert only'); assert.equal(document.activeElement, h.node);
  assert.equal(h.node.selectionStart, 11);
  await h.tick(2000); assert.deepEqual(h.pasted, []);
});

// The room's history (src/features/room): drawn once, first in the scroll and before the conversation, loaded apart, and held while the view's own
// earlier pages are still to come.
test('the reading view draws the room once at the top of its scroll, before its own conversation', t => {
  const h = dictationHarness(t), all = elements(h.tree());
  const scroll = all.find(node => node.props?.className === 'reading-scroll'), [first] = React.Children.toArray(scroll.props.children);
  const rooms = all.filter(node => node.props?.scroller);
  assert.equal(rooms.length, 1, 'one room per pane');
  assert.equal(first.type, React.Suspense, 'loaded apart: the new session is never kept waiting');
  assert.equal(first.props.children, rooms[0]);
  assert.deepEqual([rooms[0].props.scroller, rooms[0].props.terminalId], [scroll.props.ref, h.props.terminal.id]);
  assert.ok(Object.hasOwn(rooms[0].props, 'held'), 'the view’s own earlier pages hold the room back');
  const decorations = () => elements(h.tree()).find(node => node.props?.value?.frame).props.value, room = () => elements(h.tree()).find(node => node.props?.scroller).props;
  assert.deepEqual([!!rooms[0].props.held, !!decorations().hasEarlier, rooms[0].props.autoLoad], [false, false, false],
    'a whole conversation lets the room come; at the end of the view it never pages by itself');
  h.props.terminal = { ...h.props.terminal, agentStarting: true }; h.render();
  assert.deepEqual([!!room().held, !!decorations().hasEarlier], [true, true], 'while the CLI starts, the room asks nothing and its older items wait');
  const live = all.filter(node => node.props?.onInserts);
  assert.equal(live.length, 1, 'the room’s live items come from one source, loaded apart');
  assert.equal(all.find(node => node.props?.inserts !== undefined && node.props.entries).props.inserts.length, 0, 'the conversation takes them as its inserts');
});

test('reading routing commands show a notice and never enter the PTY or outbox', async t => {
  const h = workingComposerHarness(t, 'claude'), requests = [], info = { roles: [] };
  window.agentrix.routingSeats = async () => info;
  window.dispatchEvent = event => requests.push([event.type, event.detail]);
  for (const command of ['/model opus', '/effort', '/fast off']) {
    h.edit(command); h.press('Enter'); await h.tick(0);
    assert.equal(h.node.value, '');
    assert.deepEqual([h.pasted, h.written, h.popup()], [[], [], undefined]);
    assert.ok(elements(h.tree()).some(node => node.props.className === 'native-toast' && node.props.children.includes(en['模型由模型路由决定'])));
  }
  assert.deepEqual(requests, Array(3).fill(['agentrix:open-seats', { projectId: h.props.projectId, terminalId: h.props.terminal.id, info }]));
  window.agentrix.routingSeats = async () => null;
  h.edit('/model'); h.press('Enter'); await h.tick(0);
  assert.equal(h.node.value, '');
  assert.deepEqual([h.pasted, h.written, h.popup(), requests.length], [[], [], undefined, 3]);
  assert.ok(elements(h.tree()).some(node => node.props.className === 'native-toast' && node.props.children.includes(en['无法读取模型路由状态'])));
});

test('reading accepts the newest routing mode when routing seat reads resolve out of order', async t => {
  const h = dictationHarness(t), pending = [], events = [];
  let changed;
  window.agentrix.onRouting = fn => { changed = fn; return () => {}; };
  window.agentrix.routingSeats = () => new Promise(resolve => pending.push(resolve));
  window.dispatchEvent = event => events.push(event.type);
  h.remount();
  changed();
  assert.equal(pending.length, 2);
  pending[1]({ conductor: true, roles: [] });
  await h.tick(0);
  pending[0]({ conductor: false, roles: [] });
  await h.tick(0);
  window.agentrix.routingSeats = async () => ({ conductor: true, roles: [] });
  h.edit('/model'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(events, ['agentrix:open-seats']);
  assert.deepEqual(h.written, []);
});

test('welcome command rows call the existing completion callback with the cached command', () => {
  const { ReadingWelcome } = loadUI('features/reading/ReadingWelcome.tsx');
  const command = { name: '/status', source: 'builtin', description: '状态', view: 'terminal' };
  const picked = [];
  const root = ReadingWelcome({ agent: 'claude', screen: fakeScreen(), commands: [command], complete: value => picked.push(value), disabled: false });
  elements(root).find(node => node.type === 'button').props.onClick();
  assert.deepEqual(picked, [command]);
});

function readingMode(overrides = {}) {
  return loadUI('features/reading/reading-mode.ts', { react: { useSyncExternalStore: (_subscribe, snapshot) => snapshot() }, ...overrides });
}
const terminal = (id, needsInput = 'Allow command?') => ({ id, sessionId: 'session', cliActive: true, needsInput });
const isReading = (mode, value) => mode.readingShown(value, mode.useRawTerminals());

test('terminal screen callbacks return an automatic raw handoff immediately without another host update', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let rows = ['Settings', 'Esc to close'], notify;
  const mode = readingMode({ './terminal-screen.ts': { readScreen: () => ({ rows }), subscribeScreen: (_id, callback) => { notify = callback; return () => {}; } } });
  const value = { ...terminal('live-screen-return'), agent: 'codex' };
  mode.syncReading(value); t.mock.timers.tick(1500); assert.equal(isReading(mode, value), false);
  rows = composerRows('codex'); notify();
  assert.equal(isReading(mode, value), true);
  assert.equal(value.needsInput, 'Allow command?', 'the stale host notice did not need to change');
  assert.equal(mode.setReading, undefined, 'there is no manual choice of view');
});

test('removed terminals release reading monitors and handoff timers without a final exit event', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = global.window; let inventory, screen, screenDisposals = 0, stateDisposals = 0;
  global.window = { agentrix: { onState(callback) { inventory = callback; return () => { stateDisposals++; }; } } };
  t.after(() => { global.window = before; });
  const mode = readingMode({ './terminal-screen.ts': { readScreen: () => null,
    subscribeScreen(_id, callback) { screen = callback; return () => { screenDisposals++; }; } } });
  const value = { ...terminal('removed-waiting'), agent: 'codex' };
  mode.syncReading(value); inventory({ projects: [] }); t.mock.timers.tick(2000);
  assert.equal(isReading(mode, value), true); assert.equal(screenDisposals, 1); assert.equal(stateDisposals, 1);
  mode.syncReading(value); screen({ rows: [], sessionId: null }); t.mock.timers.tick(2000);
  assert.equal(isReading(mode, value), true); assert.equal(screenDisposals, 2); assert.equal(stateDisposals, 2);
  const blank = readingMode({ './terminal-screen.ts': { readScreen: () => null,
    subscribeScreen(_id, callback) { callback({ rows: [], sessionId: null }); return () => { screenDisposals++; }; } } });
  blank.syncReading(value);
  assert.equal(screenDisposals, 3); assert.equal(stateDisposals, 2, 'a synchronous unmount cannot leave a state subscription');
});

test('a late host CLI revision cannot rearm reading-mode handoff after a newer idle event', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode({ './terminal-screen.ts': { readScreen: () => ({ rows: composerRows('codex') }), subscribeScreen: () => () => {} } });
  const value = { ...terminal('ordered-handoff'), agent: 'codex', cliState: { sessionId: 'session', revision: 2, updatedAt: 2000, state: 'idle' } };
  mode.syncReading(value);
  value.cliState = { ...value.cliState, revision: 1, state: 'waiting' }; mode.syncReading(value);
  t.mock.timers.tick(3000); assert.equal(isReading(mode, value), true);
});

test('needsInput falls back at 1.5 seconds and automatically returns after acknowledgment', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode(), value = terminal('fallback');
  mode.syncReading(value); assert.equal(isReading(mode, value), true);
  t.mock.timers.tick(1499); assert.equal(isReading(mode, value), true);
  t.mock.timers.tick(1); assert.equal(isReading(mode, value), false);
  mode.syncReading(terminal(value.id, null)); assert.equal(isReading(mode, value), true);
});

test('a parsed choice cancels a pending handoff and its disappearance does not rearm that notice', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode(), value = terminal('native');
  mode.syncReading(value); t.mock.timers.tick(1000); mode.setChoiceVisible(value.id, true);
  t.mock.timers.tick(1000); assert.equal(isReading(mode, value), true);
  mode.setChoiceVisible(value.id, false); mode.syncReading(value); t.mock.timers.tick(2000);
  assert.equal(isReading(mode, value), true);
  mode.syncReading(terminal(value.id, null)); mode.syncReading(value); t.mock.timers.tick(1500);
  assert.equal(isReading(mode, value), false, 'a new notice gets its own timeout');
});

test('a choice already visible keeps reading open for a permission hook', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode(), value = terminal('already-visible');
  mode.setChoiceVisible(value.id, true); mode.syncReading(value); t.mock.timers.tick(5000);
  assert.equal(isReading(mode, value), true);
});

test('permission notice clearing or agent exit cancels its timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode(), value = terminal('cancel');
  mode.syncReading(value); mode.syncReading(terminal(value.id, null)); t.mock.timers.tick(1500);
  assert.equal(isReading(mode, value), true);
  mode.syncReading(value); mode.syncReading({ ...value, cliActive: false }); t.mock.timers.tick(1500);
  assert.equal(isReading(mode, value), true);
});

test('one automatic handoff per notice, and the reading view returns by itself when it ends or the agent exits', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode(), value = terminal('automatic');
  mode.syncReading(value); t.mock.timers.tick(1500); assert.equal(isReading(mode, value), false);
  mode.syncReading(value); t.mock.timers.tick(1500); assert.equal(isReading(mode, value), false, 'the same notice hands off once');
  mode.syncReading(terminal(value.id, null)); assert.equal(isReading(mode, value), true, 'the notice ended: back without a click');
  mode.syncReading(value); t.mock.timers.tick(1500); assert.equal(isReading(mode, value), false, 'a new notice gets its own handoff');
  mode.agentExited({ ...value, cliActive: false }); assert.equal(isReading(mode, value), true);
});

test('the owner’s own terminal never reads and never hands off, whatever its CLI waits on', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode(), value = { ...terminal('owner-shell'), agent: 'claude', ownerShell: true };
  assert.equal(isReading(mode, value), false);
  mode.syncReading(value); t.mock.timers.tick(5000);
  assert.deepEqual(mode.useRawTerminals(), [], 'nothing to hand off: it shows its terminal already');
  assert.equal(isReading(mode, { ...value, readingHistory: { key: 'k', agent: 'claude', threadId: 't' } }), false);
});

test('the decision page asks a terminal’s reading view for its terminal popup by terminal id', t => {
  const before = global.window, seen = [];
  global.window = { dispatchEvent: event => seen.push([event.type, event.detail]) };
  global.CustomEvent ??= class extends Event { constructor(type, init) { super(type); this.detail = init?.detail; } };
  t.after(() => { global.window = before; });
  const mode = readingMode();
  mode.showTerminal('decision-terminal');
  assert.deepEqual(seen, [[mode.SHOW_TERMINAL_EVENT, { terminalId: 'decision-terminal' }]]);
});

test('choice visibility and handoff timers are isolated per terminal', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mode = readingMode(), first = terminal('first'), second = terminal('second');
  mode.syncReading(first); mode.syncReading(second); mode.setChoiceVisible(first.id, true); t.mock.timers.tick(1500);
  assert.equal(isReading(mode, first), true); assert.equal(isReading(mode, second), false);
});

test('reading view requires an active agent and a live terminal session', () => {
  const mode = readingMode(), value = terminal('shell', null);
  assert.equal(mode.readingShown({ ...value, cliActive: false }, []), false);
  assert.equal(mode.readingShown({ ...value, sessionId: null }, []), false);
});

test('an identity-checked restored history may show before the CLI and disappears when unbound', () => {
  const mode = readingMode(), value = { ...terminal('restored-preview', null), sessionId: null, cliActive: false,
    readingHistory: { key: 'checked-session', agent: 'claude', threadId: 'restored' } };
  assert.equal(isReading(mode, value), true);
  assert.equal(isReading(mode, { ...value, readingHistory: null }), false);
});

test('the composer offers its hint longest first and shows the one that fits, so a narrow box reads a short hint instead of a cut-off one', async t => {
  const offered = [], narrow = { './useFittingHint': { ...require('../src/shared/useFittingHint.ts'), useFittingHint: (box, hints) => (offered.splice(0, offered.length, ...hints), hints.at(-1)) } };
  const h = dictationHarness(t, narrow);
  Object.assign(h.props.terminal, { cliActive: true, readingHistory: null });
  const shown = h.render().props.placeholder;
  const strictlyShorter = list => list.every((hint, index) => index === 0 || hint.length < list[index - 1].length);
  assert.equal(offered.length, 4); assert.ok(strictlyShorter(offered), 'longest first'); assert.ok(['输入消息…', 'Message…'].includes(offered.at(-1)), 'a 240px box and below still reads something');
  assert.equal(offered[0], en['给 {agent} 发消息，/ 查看命令，@ 提及文件，Enter 发送，Shift+Enter 换行'].replace('{agent}', /Claude Code|Codex/.exec(offered[0])[0]), 'the full hint is the one that was always shown');
  assert.ok(offered.slice(0, 3).every(hint => hint.includes(/Claude Code|Codex/.exec(offered[0])[0])), 'each form but the last still says who it is for');
  assert.equal(shown, offered[3], 'the shortest hint is the one the narrow box shows');
  const box = h.render(), note = elements(h.tree()).find(element => element.props.id === box.props['aria-describedby']);
  assert.equal(box.props.title, offered[0], 'the full hint, shortcuts included, is the narrow box’s tooltip');
  assert.match(box.props['aria-describedby'], /^reading-hint-/); assert.equal(note.props.children, offered[0], 'and its accessible description, in a hidden element');
  assert.equal(note.props.style.position, 'absolute', 'the description is not drawn');
  Object.assign(h.props.terminal, { cliActive: false });
  h.render();
  assert.deepEqual(offered, [en['会话未启动或已退出'], en['会话未运行'], en['未运行']], 'a session that is not running also steps down to a short hint');
});

test('a restored preview cannot send until its own CLI input is ready, and a different thread disables it again', async t => {
  let rows = [];
  const h = dictationHarness(t, { './terminal-screen': { useScreen: () => ({ rows }), readScreen: () => ({ rows }) } });
  Object.assign(h.props.terminal, { sessionId: null, cliActive: false, readingHistory: { key: 'history-a', agent: 'codex', threadId: 'restored' } });
  assert.equal(h.render().props.disabled, true);
  assert.equal(h.render().props.placeholder, en['历史预览，等待会话输入就绪']);
  h.edit('do not send before ready'); h.press('Enter'); await h.tick(1000);
  h.command('/status'); await h.tick(1000);
  h.dictate('/status'); await h.tick(1000);
  assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
  Object.assign(h.props.terminal, { sessionId: 'resumed-runtime', cliActive: true });
  assert.equal(h.render().props.disabled, true);
  rows = ['› Ask Codex to do anything', '', 'gpt-6.1-sol · high · 100% context left'];
  assert.equal(h.render().props.disabled, false);
  rows = ['Working...'];
  assert.equal(h.render().props.disabled, false, 'a live session stays editable during an unrecognised redraw');
  h.props.terminal.readingHistory = { key: 'new-capability', agent: 'codex', threadId: 'restored' };
  assert.equal(h.render().props.disabled, false, 'the draft remains usable while delivery waits for the CLI input');
  h.props.terminal.readingHistory = { key: 'history-b', agent: 'codex', threadId: 'different' };
  assert.equal(h.render().props.disabled, true);
});

test('a first-turn page binding cannot cancel the pending Enter or change the pending-prompt runtime slot', async t => {
  const rows = ['› Ask Codex to do anything', '', 'gpt-6.1-sol · high · 100% context left'], owners = [];
  const h = dictationHarness(t, {
    './terminal-screen': { useScreen: () => ({ rows }), readScreen: () => ({ rows }) },
    './usePendingPrompts': { usePendingPrompts: (_id, session) => { owners.push(session); return { pending: [], echo: () => 'pending:first', cancelEcho() {} }; } },
  });
  h.edit('first turn'); h.press('Enter'); await h.tick(100);
  assert.equal(h.pasted.length, 1); assert.deepEqual(h.written, []);
  h.props.terminal.readingHistory = { key: 'first-key', agent: 'codex', threadId: 'first-thread' };
  h.render(); await h.tick(400);
  assert.equal(h.written.filter(write => write.text === '\r').length, 1);
  h.props.terminal.readingHistory = { key: 'refreshed-key', agent: 'codex', threadId: 'first-thread' };
  h.render(); await h.tick(700);
  assert.ok(owners.every(owner => owner === 'session'));
});

test('pending echoes survive a newly learned thread but a real thread or runtime switch clears them', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { usePendingPrompts } = loadUI('features/reading/usePendingPrompts.ts', { './pending-prompts': require('../src/features/reading/pending-prompts.ts'), react: {
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(), useMemo: make => make(), useLayoutEffect: run => run(),
  } });
  const id = 'pending-identity-test';
  usePendingPrompts(id, 'runtime', []).echo('still sending');
  assert.equal(usePendingPrompts(id, 'runtime', [], 'first-thread').pending.length, 1);
  assert.equal(usePendingPrompts(id, 'runtime', [], 'different-thread').pending.length, 0);
  usePendingPrompts(id, 'runtime', [], 'different-thread').echo('second send');
  assert.equal(usePendingPrompts(id, 'new-runtime', [], 'different-thread').pending.length, 0);
});

test('a read-only preview suppresses stale screen choices and approval cards', t => {
  const h = dictationHarness(t);
  h.screen.choice = { kind: 'permission', options: [], question: 'stale screen' };
  Object.assign(h.props.terminal, { cliActive: false, readingHistory: { key: 'preview', agent: 'codex', threadId: 'saved' }, nativeApprovals: [{ token: 'stale' }] });
  assert.equal(h.render().props.disabled, true);
  assert.equal(elements(h.tree()).some(node => node.props.choice || node.props.request), false);
});

// Dialog coverage uses the real ReadingView and parser, including frames that no parser recognises.
const { popupHarness } = require('./reading-popup-coverage.test.cjs');
for (const type of ['input', 'textarea', 'select', 'contenteditable']) test('a dialog opens without taking focus from a focused ' + type, t => {
  const h = popupHarness(t);
  const editable = { matches: selector => selector.split(/,\s*/).includes(type), isContentEditable: type === 'contenteditable' };
  // Textareas are also protected while typing outside the reader; other editors are within its root.
  h.tree().props.ref.current = { contains: target => target === editable };
  document.activeElement = editable;
  h.view.rows = ['Settings', 'Esc to close']; h.render();
  h.tree().props.ref.current = { contains: target => target === editable };
  h.tick(3000);
  assert.ok(h.popup()); assert.equal(h.popup().props.focus, false); assert.equal(document.activeElement, editable);
  assert.deepEqual(h.writes, []); assert.deepEqual(h.pastes, []);
});

test('the terminal surface follows reading intent even before the reading subtree exists, and the owner’s terminal stays a terminal', () => {
  const mode = readingMode(), value = { ...terminal('surface', null), title: 'Terminal', status: 'shell' };
  const { ProjectTerminals } = loadUI('features/terminal/ProjectTerminals.tsx', {
    './reading-mode': mode,
    './NativeSessionView': { NativeSessionView: () => null }, './NativePathNote': { NativePathNote: () => null },
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeShown: () => false, ensureNativeSession() {} },
    './ReadingView': { ReadingView: () => null },
    './lead-sync': { LeadSync: () => null }, './TerminalPane': { TerminalPane: props => React.createElement('div', { className: 'terminal-host', 'data-focused': props.focused }) },
    './LeadStart': { LeadStart: () => null }, './VoiceButton': { VoiceButton: () => null },
    './useProjectReorder': { useReorder: () => ({}) },
  });
  const render = terminal => renderToStaticMarkup(React.createElement(ProjectTerminals, {
    project: { id: 'project', name: 'Project', terminals: [terminal] }, focused: true, activeId: value.id, setActiveId() {}, fontSize: 14,
  }));
  const starting = render({ ...value, cliActive: false, agentStarting: true });
  assert.match(starting, /data-reading="true"/); assert.match(starting, /data-focused="false"/);
  const reading = render(value);
  assert.match(reading, /data-reading="true"/); assert.doesNotMatch(reading, /class="reading-view"/);
  const raw = render({ ...value, ownerShell: true });
  assert.match(raw, /data-reading="false"/); assert.match(raw, /data-focused="true"/);
  assert.match(render({ ...value, cliActive: false }), /data-reading="false"/, 'ordinary shells remain visible');
});

test('the terminal grid forwards project visibility to the reader without focusing a hidden project', () => {
  const seen = [], mode = readingMode(), value = terminal('visibility', null);
  const { ProjectTerminals } = loadUI('features/terminal/ProjectTerminals.tsx', {
    './reading-mode': mode,
    './NativeSessionView': { NativeSessionView: () => null }, './NativePathNote': { NativePathNote: () => null },
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeShown: () => false, ensureNativeSession() {} },
    './ReadingView': { ReadingView: props => { seen.push(props); return null; } }, './lead-sync': { LeadSync: () => null }, './TerminalPane': { TerminalPane: () => null },
    './LeadStart': { LeadStart: () => null }, './useProjectReorder': { useReorder: () => ({}) },
  });
  for (const visible of [false, true]) {
    renderToStaticMarkup(React.createElement(ProjectTerminals, { project: { id: 'project', name: 'Project', terminals: [value] },
      focused: true, visible, activeId: value.id, setActiveId() {}, fontSize: 14 }));
    assert.equal(seen.at(-1).visible, visible); assert.equal(seen.at(-1).autoFocus, visible);
  }
});

test('a restored preview and live splits keep the same order and fallback selection in small and expanded cards', () => {
  const mode = readingMode(), { ProjectTerminals } = loadUI('features/terminal/ProjectTerminals.tsx', {
    './NativeSessionView': { NativeSessionView: () => null }, './NativePathNote': { NativePathNote: () => null },
    './native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeShown: () => false, ensureNativeSession() {} },
    './reading-mode': mode, './ReadingView': { ReadingView: () => null }, './lead-sync': { LeadSync: () => null }, './TerminalPane': { TerminalPane: () => null },
    './LeadStart': { LeadStart: () => null }, './useProjectReorder': { useReorder: () => ({}) },
  });
  const first = { ...terminal('preview', null), title: 'Preview', cliActive: false, sessionId: null, readingHistory: { key: 'preview-key', agent: 'codex', threadId: 'saved' } };
  const second = { ...terminal('live', null), title: 'Live' };
  for (const focused of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(ProjectTerminals, {
      project: { id: 'project', name: 'Project', terminals: [first, second] }, focused, activeId: null, setActiveId() {}, fontSize: 14,
    }));
    assert.ok(html.indexOf('data-terminal-slot="preview"') < html.indexOf('data-terminal-slot="live"'));
    assert.match(html, /class="terminal-split is-active-terminal\s*"[^>]*data-terminal-id="preview"/);
  }
});

function readingHarness(t, entries = [], overrides = {}) {
  const tail = require('../src/features/reading/useVisibleTail.ts');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => ({ innerHTML: '', querySelectorAll: () => [] }) } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else delete globalThis.window;
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument); else delete globalThis.document;
  });
  const state = { entries, pending: [], terminal: { id: 'terminal', sessionId: 'session', agent: 'codex', cliActive: true, needsInput: null } };
  const parsed = [], icon = () => React.createElement('svg');
  // A sent message's quote block is laid out by the same Markdown renderer, so it gets the same stubs.
  const markdownStubs = { './markdown-escape': { readingMarked: { parse: text => { parsed.push(text); return text; } } }, dompurify: { default: () => ({ sanitize: html => html }) }, ...overrides };
  const environment = {
    './markdown-escape': markdownStubs['./markdown-escape'], dompurify: markdownStubs.dompurify,
    '@phosphor-icons/react': new Proxy({}, { get: () => icon }),
    './action-text': { stepVerb: tool => tool.kind, actionText: tool => tool.target }, './voice-input': {}, './terminal-screen': { useScreen: () => ({ rows: composerRows(state.terminal.agent, state.terminal.codexActivity === 'working' ? 'working' : 'idle') }) },
    './typing': { isTyping: () => false, hasEditingFocus: () => false },
    './agent-screen': { parseAgentScreen },
    './ReadingWelcome': { ReadingWelcome: () => React.createElement('p', null, 'welcome preserved') },
    './ReadingChoice': {}, './ReadingQuestion': {}, './reading-mode': {},
    './useStickToBottom': { useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, holdPosition() {}, toBottom() {} }) },
    './useReadingConversation': { conversationKey: () => 'session', useReadingHistory: () => historySnapshot(state.entries) },
    './useVisibleTail': tail, './reading.css': {},
    './useMentions': { useMentions: () => ({ open: false }) }, './MentionPalette': { MentionPalette: () => null },
    './pending-prompts': require('../src/features/reading/pending-prompts.ts'),
    './usePendingPrompts': { usePendingPrompts: () => ({ pending: state.pending, echo() {}, cancelEcho() {} }) },
    './PendingPromptEntries': loadUI('features/reading/PendingPromptEntries.tsx', markdownStubs),
    './markdown-parse': { parseMarkdown: async () => null, parsedMarkdown: () => undefined },
    './FileCards': { FileCards: ({ files }) => React.createElement('div', { className: 'file-cards' }, files.join(',')), previewable: () => true },
    './reading-command': require('../src/features/reading/reading-command.ts'),
    './reading-welcome': { useWelcomeStarting: () => false },
    './cli-panel': require('../src/features/reading/cli-panel.ts'),
    './i18n': { currentLanguage: () => 'en', t: (text, values) => (en[text] ?? text).replace(/\{(\w+)\}/g, (_, name) => String(values?.[name] ?? name)) },
    ...overrides,
  };
  const { ReadingView, Markdown } = loadUI('features/reading/ReadingView.tsx', environment);
  const render = () => renderToStaticMarkup(React.createElement(ReadingView, {
    projectId: 'project', terminal: state.terminal,
    autoFocus: false, onShowTerminal() {}, onError() {}, onOpenLink() {},
  }));
  return { state, render, parsed, ReadingView, Markdown, environment };
}

test('reading combines registered Claude routing commands without replacing the last completed round or owner commands', t => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const { leadRoutingScope, trackLeadRouting } = require('../src/shared/lead-routing-notices.ts');
  const log = new ConversationLog();
  const feed = (uuid, at, text, type = 'user') => claudeConversation(log, {
    type, uuid, timestamp: new Date(at).toISOString(), message: { content: type === 'user' ? text : [{ type: 'text', text }] },
  });
  feed('request', 900, 'Explain the change');
  feed('reply', 950, 'Here is the explanation.', 'assistant');
  feed('auto-model', 1010, '<command-name>/model</command-name><command-message>model</command-message><command-args></command-args>');
  feed('echo', 1020, '<local-command-stdout>Set model to `Fable 5.2` for this session only</local-command-stdout>');
  feed('auto-effort', 1110, '/effort');
  feed('owner-model', 1130, '/model');
  feed('owner-effort', 1140, '/effort');
  const h = readingHarness(t, log.list.slice(0, 4));
  Object.assign(h.state.terminal, { id: 'routing-terminal', agent: 'claude', codexActivity: 'idle', readingHistory: { threadId: 'routing-thread' } });
  const route = trackLeadRouting(leadRoutingScope(h.state.terminal));
  route.submit('/model', 1000)(1030);
  const closeEffort = route.submit('/effort', 1100);
  assert.doesNotMatch(h.render(), /reading-routing-notice|>\/model<|>\/effort</);
  closeEffort(1120);
  route.finish({ model: 'Fable 5.2', effort: 'high' });
  const confirmed = h.render();
  assert.equal((confirmed.match(/reading-routing-notice/g) ?? []).length, 1);
  assert.match(confirmed, /Model routing switched to Fable 5\.2 · high/);
  assert.match(confirmed, /class="result-status is-done" role="status" aria-label="Done"/);
  assert.doesNotMatch(confirmed, /Set model to|>\/model<|>\/effort<|Queued/);
  h.state.entries = log.list;
  const owner = h.render();
  for (const command of ['/model', '/effort']) assert.equal(owner.split(`>${command}<`).length - 1, 1);
  for (const replacement of [{ sessionId: 'reopened' }, { readingHistory: { threadId: 'another-thread' } }, { id: 'another-terminal' }]) {
    const original = h.state.terminal;
    h.state.terminal = { ...original, ...replacement };
    const reopened = h.render();
    assert.doesNotMatch(reopened, /reading-routing-notice/);
    for (const command of ['/model', '/effort']) assert.equal(reopened.split(`>${command}<`).length - 1, 2);
    h.state.terminal = original;
  }
});

test('reading reports effort-only and unconfirmed routes and leaves ambiguous or argument-bearing commands with the owner', t => {
  const { leadRoutingScope, trackLeadRouting } = require('../src/shared/lead-routing-notices.ts');
  const command = (id, at, text, original = text) => ({ id, at, role: 'user', text, original });
  const h = readingHarness(t, [command('effort', 1010, '/effort'), command('failed', 1110, '/model'),
    command('with-args', 1120, '/model', '<command-name>/model</command-name><command-args>opus</command-args>'),
    command('duplicate-a', 1210, '/model'), command('duplicate-b', 1220, '/model')]);
  Object.assign(h.state.terminal, { id: 'routing-effort', agent: 'claude', codexActivity: 'idle' });
  const scope = leadRoutingScope(h.state.terminal);
  const effort = trackLeadRouting(scope), failed = trackLeadRouting(scope), ambiguous = trackLeadRouting(scope);
  effort.submit('/effort', 1000)(1030);
  effort.finish({ effort: 'high' });
  failed.submit('/model', 1100)(1130);
  failed.finish({ incomplete: true });
  ambiguous.submit('/model', 1200)(1230);
  ambiguous.finish({ model: 'Opus 5.5' });
  const html = h.render();
  assert.match(html, /Model routing changed thinking effort to high/);
  assert.match(html, /Model routing switch did not complete/);
  assert.doesNotMatch(html, /Model routing switched to|>\/effort</);
  assert.equal(html.split('>/model<').length - 1, 3);
});

test('reading shows an incomplete switch before its CLI receipt, then shows the same note once', t => {
  const { leadRoutingScope, setLeadRoutingFailure, setLeadRoutingPending, trackLeadRouting } = require('../src/shared/lead-routing-notices.ts');
  const h = readingHarness(t, []);
  Object.assign(h.state.terminal, { id: 'routing-no-receipt', agent: 'claude', codexActivity: 'idle' });
  const scope = leadRoutingScope(h.state.terminal), route = trackLeadRouting(scope), notice = { incomplete: true };
  t.after(() => { setLeadRoutingPending(scope, null); setLeadRoutingFailure(scope, null); });
  const waiting = /reading-routing-notice"[^>]*>After this turn, switch to high/g;
  setLeadRoutingPending(scope, { effort: 'high' });
  assert.equal([...h.render().matchAll(waiting)].length, 1);
  h.state.entries = [{ id: 'prompt', at: 990, role: 'user', text: 'keep working' }];
  assert.equal([...h.render().matchAll(waiting)].length, 1);
  route.submit('/model', 1000)(1030); route.finish(notice);
  setLeadRoutingFailure(scope, { targetModel: 'opus', notice });
  const note = /reading-routing-notice"[^>]*>Model routing switch did not complete/g;
  assert.equal([...h.render().matchAll(note)].length, 1);
  assert.equal([...h.render().matchAll(waiting)].length, 0);
  setLeadRoutingPending(scope, null);
  h.state.entries = [{ id: 'receipt', at: 1010, role: 'user', text: '/model', original: '/model' }];
  assert.equal([...h.render().matchAll(note)].length, 1);
  h.state.entries = [];
  setLeadRoutingFailure(scope, null);
  assert.equal([...h.render().matchAll(note)].length, 0);
});

test('an automatic /fast refusal renders gray and leaves the owner fast command visible', t => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const { leadRoutingScope, trackLeadRouting } = require('../src/shared/lead-routing-notices.ts');
  const log = new ConversationLog();
  for (const [uuid, at, args] of [['auto', 1010, 'on'], ['manual', 1020, 'off']]) {
    const content = `<command-name>/fast</command-name>\n<command-message>fast</command-message>\n<command-args>${args}</command-args>`;
    claudeConversation(log, { type: 'user', uuid, timestamp: new Date(at).toISOString(), message: { content } });
  }
  const h = readingHarness(t, log.list);
  Object.assign(h.state.terminal, { id: 'routing-fast', agent: 'claude', codexActivity: 'idle' });
  const route = trackLeadRouting(leadRoutingScope(h.state.terminal));
  route.submit('/fast on', 1000)(1030);
  route.finish({ incomplete: true, fastError: { target: true, reason: 'Fast mode requires usage credits · /usage-credits to turn them on' } });
  const html = h.render();
  assert.match(html, /reading-routing-notice">Fast mode was not turned on: Fast mode requires usage credits · \/usage-credits to turn them on/);
  assert.equal(html.split('>/fast<').length - 1, 1);
});

test('Markdown can opt into soft line breaks without changing the reading view default', t => {
  const { Markdown } = readingHarness(t, [], { './markdown-escape': require('../src/features/reading/markdown-escape.ts') });
  const text = 'First line\ncontinues here.';
  const render = softBreaks => renderToStaticMarkup(React.createElement(Markdown, { text, softBreaks }));
  assert.match(render(true), /<p>First line\ncontinues here\.<\/p>/);
  assert.match(render(false), /<p>First line<br>continues here\.<\/p>/);
  assert.match(render(undefined), /<p>First line<br>continues here\.<\/p>/);
});

test('reading entry rendering parses only the last two pages (16 blocks) inside a turn and leaves the welcome branch intact', t => {
  const { state, render, parsed } = readingHarness(t, Array.from({ length: 400 }, (_, index) => ({ id: String(index), at: 0, role: 'assistant', text: `answer-${index}` })));
  const html = render();
  assert.equal(parsed.length, 16);
  assert.equal(parsed[0], 'answer-384'); assert.equal(parsed.at(-1), 'answer-399');
  assert.match(html, /Show earlier conversation \(384\)/);
  assert.doesNotMatch(html, /answer-383/);
  assert.equal((html.match(/class="reading-step is-agent/g) || []).length, 1);
  state.entries = []; parsed.length = 0;
  assert.match(render(), /welcome preserved/); assert.equal(parsed.length, 0);
});

const timelineSections = html => html.split(/(?=<div class="reading-step is-)/).filter(part => part.startsWith('<div class="reading-step is-'));
const readingEntry = (id, role, minute, extra = {}) => ({ id, role, at: new Date(2026, 9, 17, 16, minute).getTime(), ...extra });
const readingTool = (id, minute, extra = {}) => readingEntry(id, 'tool', minute, { tool: { kind: 'command', tool: 'shell', target: id, done: true, failed: false, ...extra } });

test('the main conversation is the agents’ words and what they made: no tool step, group or time of a step, and the files they wrote stay', t => {
  const { state, render } = readingHarness(t, [
    readingEntry('u1', 'user', 10, { text: 'first prompt' }), readingTool('skill', 11, { kind: 'skill' }),
    readingEntry('a1', 'assistant', 12, { text: 'first reply' }), readingEntry('a2', 'assistant', 13, { text: 'second reply' }),
    readingTool('cmd', 14), readingEntry('a3', 'assistant', 15, { text: 'third reply' }),
    readingEntry('u2', 'user', 16, { text: 'next prompt' }),
    readingTool('edit', 17, { kind: 'edit', written: ['report.md'] }), readingTool('failed command', 17, { failed: true }),
    readingTool('running command', 18, { done: false, detail: 'still processing' }),
  ]);
  for (const agent of ['claude', 'codex']) {
    state.terminal.agent = agent;
    const html = render(), sections = timelineSections(html);
    assert.equal((html.match(/class="reading-content\b/g) || []).length, 1, 'one content container owns the timeline rail');
    assert.match(html, /class="reading-content conversation-feed"[^>]*><div class="reading-step is-user/, 'the feed preserves direct rail children');
    assert.deepEqual(sections.map(section => section.match(/reading-step is-(\w+)/)[1]), ['user', 'agent', 'user', 'agent']);
    assert.equal((html.match(/class="reading-node"/g) || []).length, 4);
    assert.doesNotMatch(html, /reading-tools|reading-turn-tools/, 'no group of steps and nothing to unfold');
    assert.equal((html.match(/class="reading-assistant /g) || []).length, 3);
    assert.equal((html.match(new RegExp(`<b class="reading-step-label">${agent === 'claude' ? 'Claude Code' : 'Codex'}</b>`, 'g')) || []).length, 2);
    assert.deepEqual([...sections[1].matchAll(/class="reading-turn-(tools|message)/g)].map(match => match[1]), ['message', 'message', 'message']);
    assert.match(sections[1], /first reply[\s\S]*second reply[\s\S]*third reply/);
    for (const minute of [10, 12, 13, 15, 16]) assert.ok(html.includes(`dateTime="${new Date(2026, 9, 17, 16, minute).toISOString()}"`));
    for (const minute of [11, 14]) assert.ok(!html.includes(`dateTime="${new Date(2026, 9, 17, 16, minute).toISOString()}"`), 'a step has no time of its own, nor gives one to the name line');
    assert.match(sections[3], /<span class="result-status[^"]*" role="status"[^>]*title="Started 16:16"/, 'the latest round’s name line tells its end; when it was asked is the tooltip');
    assert.doesNotMatch(sections[3], /failed command|still processing|skill|cmd/, 'what a step did is the agent’s work, not the conversation');
    assert.match(sections[3], /class="reading-produced"><div class="file-cards">report.md/, 'a document the round wrote is part of its answer');
    assert.ok(sections[3].indexOf('report.md') < sections[3].indexOf('class="result-actions"'));
  }
});

test('a reply that calls the owner keeps its @主人 paragraph marked in history, and the pane says 需要你决定 only while main waits on it', t => {
  const ask = '已经查完。\n\n@主人 超时选 30 秒还是 60 秒？';
  const { state, render } = readingHarness(t, [readingEntry('u1', 'user', 10, { text: 'check it' }), readingEntry('a1', 'assistant', 11, { text: ask, mentionsOwner: true })]);
  Object.assign(state.terminal, { agent: 'claude', codexActivity: 'complete', awaitingDecision: null });
  const history = render();
  assert.match(history, /<div class="reading-owner-ask"><span class="reading-room-mark">@主人<\/span>/, 'a reopened history keeps the mark');
  assert.doesNotMatch(history, /Needs your decision|reading-decision/, 'and never the waiting state');
  state.terminal.awaitingDecision = { id: 'terminal:session:a1', at: 1, excerpt: '@主人 超时选 30 秒还是 60 秒？' };
  const waiting = render();
  assert.match(waiting, /class="reading-status is-waiting reading-decision" role="status"><button type="button" class="text-button" title="@主人 超时选 30 秒还是 60 秒？">Needs your decision<\/button>/);
  assert.match(waiting, /<textarea(?![^>]*disabled)/, 'waiting on a decision locks nothing: the box stays open for the answer');
});

test('a sub-agent step names its role on one line with an ellipsis and the whole role in its title, never broken letter by letter', t => {
  readingHarness(t);
  const { ConversationFeed } = loadUI('features/reading/ConversationFeed.tsx', { './action-text': { stepVerb: step => step.kind }, './Markdown': { Markdown: ({ text }) => text },
    './FileCards': { FileCards: () => null, previewable: () => false } });
  const entries = [readingEntry('u1', 'user', 10, { text: 'go' }), readingTool('检查现有测试覆盖', 11, { kind: 'agent', tool: 'Task', done: false, detail: 'general-purpose' })];
  // A split: a feed with no reader around it keeps the steps.
  const html = renderToStaticMarkup(React.createElement(ConversationFeed, { entries, agent: 'claude', projectId: 'p', live: true, onError: assert.fail }));
  assert.match(html, /<li class="[^"]*reading-tool-agent"[^>]*>[\s\S]*<small title="general-purpose">general-purpose<\/small>/);
  const flow = readCss('src/features/reading/reading-flow.css');
  assertRule(flow, '.reading-tools-tree li.reading-tool-agent > small', { overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
});

test('live thinking and confirmation stay inside the latest agent, including a tools-only history', t => {
  const { state, render } = readingHarness(t, [readingTool('leading', 11)]);
  state.terminal.codexActivity = 'working';
  let sections = timelineSections(render());
  assert.equal(sections.length, 1); assert.match(sections[0], /role="status"/); assert.doesNotMatch(sections[0], /reading-tools|leading/, 'only the line that says what it does');
  assert.match(sections[0], /<b class="reading-step-label">[^<]*<\/b>[\s\S]*Thinking…/);
  assert.doesNotMatch(sections[0], /Codex is thinking/, 'the line says what happens; its head says who');
  state.terminal.needsInput = 'confirm this command';
  sections = timelineSections(render());
  assert.equal(sections.length, 1); assert.match(sections[0], /confirm this command/);
  state.entries = [readingEntry('user', 'user', 12, { text: 'new prompt' })];
  sections = timelineSections(render());
  assert.deepEqual(sections.map(section => section.match(/reading-step is-(\w+)/)[1]), ['user', 'agent']);
  state.entries = [readingTool('failed only', 13, { failed: true })];
  state.terminal.codexActivity = 'idle'; state.terminal.needsInput = null;
  assert.deepEqual(timelineSections(render()), [], 'steps alone, with no round they end, leave nothing to read');
  state.entries = [readingEntry('ask', 'user', 12, { text: 'run it' }), readingTool('failed only', 13, { failed: true })];
  sections = timelineSections(render());
  assert.equal(sections.length, 2); assert.match(sections[1], /class="reading-step is-agent is-codex is-failed is-latest"/);
  assert.doesNotMatch(sections[1], /reading-tools/);
  assert.match(sections[1], /<p class="result-failure" role="note">failed only failed<\/p>/, 'the step that stopped the round is its failure, said where the answer would be');
});

test('pending users retain their cards and a new sending prompt separates live agent turns; queued users wait after the active agent', t => {
  const { state, render } = readingHarness(t, [readingEntry('reply', 'assistant', 11, { text: 'answer' })]);
  state.terminal.codexActivity = 'working';
  state.pending = [{ id: 'pending', at: readingEntry('', 'user', 12).at, text: 'next prompt', sending: true }];
  let sections = timelineSections(render());
  assert.deepEqual(sections.map(section => section.match(/reading-step is-(\w+)/)[1]), ['agent', 'user', 'agent']);
  assert.match(sections[1], /reading-pending is-sending/); assert.match(sections[2], /role="status"/);
  state.entries.push(readingEntry('queued', 'user', 12, { text: 'next prompt', queued: true }));
  sections = timelineSections(render());
  assert.deepEqual(sections.map(section => section.match(/reading-step is-(\w+)/)[1]), ['agent', 'user']);
  assert.match(sections[0], /role="status"/); assert.match(sections[1], /reading-pending is-queued/);
});

test('Claude assistant text renders between tool calls as transcript blocks arrive', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const { createConversationBuffer } = require('../src/features/reading/conversation-buffer.ts');
  const { state, render } = readingHarness(t);
  state.terminal.agent = 'claude'; state.terminal.codexActivity = 'working';
  const buffer = createConversationBuffer(entries => { state.entries = entries; }, true);
  t.after(() => buffer.dispose());
  const log = new ConversationLog(change => buffer.push({ changes: [change.entry] }));
  buffer.snapshot([]);
  const blocks = [
    { type: 'text', text: 'FIRST_VISIBLE_REPLY' },
    { type: 'tool_use', id: 'toolu_first', name: 'Read', input: { file_path: 'first-probe.txt' } },
    { type: 'text', text: 'MIDDLE_VISIBLE_REPLY' },
    { type: 'tool_use', id: 'toolu_second', name: 'Read', input: { file_path: 'second-probe.txt' } },
    { type: 'text', text: 'FINAL_VISIBLE_REPLY' },
  ];
  for (const [index, block] of blocks.entries()) {
    // Claude writes a separate UUID per block. Blocks from one provider response can share a message ID.
    claudeConversation(log, { type: 'assistant', uuid: `block-${index}`, timestamp: new Date(1000 + index).toISOString(),
      message: { id: index < 2 ? 'msg_first' : index < 4 ? 'msg_second' : 'msg_final', stop_reason: null, content: [block] } });
    t.mock.timers.tick(50);
    const html = render();
    const arrived = blocks.slice(0, index + 1);
    assert.deepEqual(state.entries.map(entry => entry.role), arrived.map(item => item.type === 'text' ? 'assistant' : 'tool'));
    assert.deepEqual(html.match(/(?:FIRST|MIDDLE|FINAL)_VISIBLE_REPLY/g), arrived.filter(item => item.type === 'text').map(item => item.text));
    if (block.type === 'tool_use') assert.ok(!html.includes(block.input.file_path), 'a step between the words is not drawn');
  }
});

test('real Claude queue records render without an echo and promote once in producer order', t => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const log = new ConversationLog(), timestamp = '2026-10-17T01:00:00Z';
  // The reply in hand began before the message queued behind it: the conversation places a waiting message by when it was sent.
  log.put({ ...readingEntry('active', 'assistant', 0, { text: 'active reply' }), at: Date.parse(timestamp) - 60_000 });
  claudeConversation(log, { type: 'queue-operation', operation: 'enqueue', timestamp, content: 'QUEUED_FROM_TERMINAL' });
  const { state, render } = readingHarness(t, log.list);
  state.terminal.agent = 'claude'; state.terminal.codexActivity = 'working';
  let html = render(), sections = timelineSections(html);
  assert.deepEqual(sections.map(section => section.match(/reading-step is-(\w+)/)[1]), ['agent', 'user']);
  assert.match(sections[0], /role="status"/); assert.match(sections[1], /reading-pending is-queued/);
  assert.equal((html.match(/QUEUED_FROM_TERMINAL/g) || []).length, 1);
  assert.match(sections[1], new RegExp(`dateTime="${timestamp.replace('Z', '.000Z')}"`));
  state.pending = [{ id: 'echo', role: 'user', text: 'QUEUED_FROM_TERMINAL', at: Date.parse(timestamp) - 100, sending: true }];
  assert.equal((render().match(/QUEUED_FROM_TERMINAL/g) || []).length, 1, 'an echo adds no duplicate');
  claudeConversation(log, { type: 'queue-operation', operation: 'dequeue', timestamp, content: 'QUEUED_FROM_TERMINAL' });
  claudeConversation(log, { type: 'attachment', uuid: 'accepted', timestamp, attachment: { type: 'queued_command', prompt: 'QUEUED_FROM_TERMINAL' } });
  state.entries = log.list;
  const prompts = require('../src/features/reading/pending-prompts.ts');
  state.pending = prompts.reconcilePendingPrompts({ sessionId: 'session', seen: [], prompts: state.pending }, 'session', state.entries, Date.parse(timestamp)).prompts;
  html = render(); sections = timelineSections(html);
  assert.equal((html.match(/QUEUED_FROM_TERMINAL/g) || []).length, 1);
  assert.match(sections[0], /active reply/); assert.match(sections[1], /QUEUED_FROM_TERMINAL/);
  assert.doesNotMatch(html, /is-queued/);
  state.entries = log.list.filter(entry => entry.role === 'user').map(entry => ({ ...entry, queued: true }));
  html = render(); assert.match(html, /QUEUED_FROM_TERMINAL/); assert.doesNotMatch(html, /welcome preserved/);
});

test('Claude resume shows the lost card until a later same-text send is taken up', t => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const { addPendingPrompt, createPendingPrompts, reconcilePendingPrompts } = require('../src/features/reading/pending-prompts.ts');
  const log = new ConversationLog(), sessionId = 'session', content = 'Is there a better approach?';
  const stamp = offset => new Date(Date.UTC(2026, 10, 25, 14, 31) + offset).toISOString();
  const enqueue = offset => ({ type: 'queue-operation', operation: 'enqueue', timestamp: stamp(offset), sessionId, content });
  const resume = { type: 'attachment', uuid: 'resume', timestamp: stamp(33000), sessionId, version: '2.1.332', isSidechain: false,
    attachment: { type: 'hook_success', hookEvent: 'SessionStart', hookName: 'SessionStart:resume', exitCode: 0 } };
  const { state, render } = readingHarness(t);
  Object.assign(state.terminal, { agent: 'claude', codexActivity: 'working' });
  let pending = createPendingPrompts(sessionId);
  const send = (id, offset) => { pending = addPendingPrompt(pending, id, content, Date.parse(stamp(offset))); };
  const feed = (record, queueOnly = false) => claudeConversation(log, record, undefined, { queueOnly });
  const html = () => {
    state.entries = log.list;
    pending = reconcilePendingPrompts(pending, sessionId, log.list, Date.parse(stamp(42000)));
    state.pending = pending.prompts;
    return render();
  };

  // Claude Code 2.1.332 left just the enqueue in the previous process. Its resume did not consume it.
  send('before-resume', 32800); feed(enqueue(32926), true);
  assert.match(html(), /reading-pending is-queued/);
  feed(resume, true);
  const restored = html();
  assert.match(restored, /reading-pending is-undelivered/);
  assert.match(restored, /Not delivered: the agent did not receive this message/);
  assert.match(restored, /<button[^>]*>Send again<\/button>/);
  assert.match(restored, /<button[^>]*>Discard<\/button>/);
  assert.doesNotMatch(restored, /is-queued/);
  assert.equal(restored.split(content).length - 1, 1);
  assert.deepEqual(pending.prompts, []);

  feed({ type: 'user', uuid: 'older', sessionId, timestamp: stamp(32900), message: { content }, parentUuid: null });
  assert.match(html(), /reading-pending is-undelivered/, 'an older same-text user message does not replace the card');
  feed(enqueue(32926), true);
  send('after-resume', 33100); feed(enqueue(33200));
  feed(resume);
  const queued = html();
  assert.match(queued, /reading-pending is-queued/);
  assert.match(queued, /reading-pending is-undelivered/);
  const source = 'command', delivery = 'delivery', sent = stamp(33110);
  const absorbed = { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', timestamp: stamp(42899),
    sessionId, content, commandUuid: source, deliveryId: delivery };
  const receipt = { type: 'attachment', uuid: 'attachment', sessionId, timestamp: sent, isSidechain: false, version: '2.1.332',
    renderedRole: 'system', rendered: [{ content: `<system-reminder>\nThe user sent a new message while you were working:\n${content}\n</system-reminder>` }],
    attachment: { type: 'queued_command', prompt: content, commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true,
      source_uuid: source, delivery_id: delivery, timestamp: sent } };
  feed(absorbed); feed(receipt); feed(receipt); feed(enqueue(32926), true);
  const delivered = html();
  const userSections = timelineSections(delivered).filter(section => section.includes(content));
  assert.equal(userSections.length, 2);
  assert.equal(userSections.filter(section => /reading-step is-user/.test(section) && !section.includes('reading-pending')).length, 2);
  assert.doesNotMatch(delivered, /is-queued|is-undelivered|while you were working/);
  assert.deepEqual(pending.prompts, []);
});

test('a direct Claude user message replaces only one of two identical lost queue messages', () => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const { pendingPromptCards } = require('../src/features/reading/pending-prompts.ts');
  const log = new ConversationLog(), content = 'Run this manually';
  const feed = (ms, record) => claudeConversation(log, { timestamp: new Date(ms).toISOString(), ...record });
  feed(1000, { type: 'queue-operation', operation: 'enqueue', uuid: 'one', content });
  feed(2000, { type: 'queue-operation', operation: 'enqueue', uuid: 'two', content });
  feed(3000, { type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'SessionStart', hookName: 'SessionStart:resume' } });
  const direct = { type: 'user', uuid: 'manual-send', message: { content } };
  feed(4000, direct);
  feed(4000, direct);
  assert.deepEqual(pendingPromptCards([], log.list).prompts.map(prompt => prompt.id), ['q:two']);
  feed(5000, { ...direct, uuid: 'second-manual-send' });
  assert.deepEqual(pendingPromptCards([], log.list).prompts, []);
});

test('recovered Claude messages send only on request and discard only the chosen card', async t => {
  const cardModule = loadUI('features/reading/PendingPromptEntries.tsx', { './Markdown': { Markdown: ({ text }) => text } });
  const h = workingComposerHarness(t, 'claude', { './PendingPromptEntries': cardModule });
  const storage = new Map();
  stubGlobals(t, { localStorage: { getItem: id => storage.get(id), setItem: (id, value) => storage.set(id, value) } });
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const log = new ConversationLog();
  const enqueue = (uuid, at, content) => claudeConversation(log, { type: 'queue-operation', operation: 'enqueue', uuid, timestamp: new Date(at).toISOString(), content });
  enqueue('retry', 1000, '<pasted_content>\nSend this again\n</pasted_content>');
  enqueue('discard', 2000, 'Discard this one');
  claudeConversation(log, { type: 'attachment', timestamp: new Date(3000).toISOString(),
    attachment: { type: 'hook_success', hookEvent: 'SessionStart', hookName: 'SessionStart:resume' } });
  enqueue('waiting', 4000, 'Still queued');
  h.view.records = [...log.list];
  const pending = () => elements(h.tree()).find(element => element.type?.name === 'PendingPromptEntries').props;
  const action = (id, label) => {
    const props = pending(), prompt = props.prompts.find(prompt => prompt.id === id);
    assert.ok(prompt && props.undelivered(prompt));
    const card = cardModule.PendingPromptEntries({ ...props, prompts: [prompt] });
    return elements(card).find(button => button.type === 'button' && button.props.children === label).props.onClick;
  };
  await h.tick(25000);
  assert.deepEqual(h.pasted, []);
  assert.deepEqual(h.written, []);
  action('q:discard', 'Discard')();
  h.render();
  assert.deepEqual(pending().prompts.map(prompt => prompt.id), ['q:retry', 'q:waiting']);
  assert.equal(pending().queued(pending().prompts[1]), true);

  const sendAgain = action('q:retry', 'Send again');
  sendAgain(); sendAgain();
  h.render(); await h.tick(0); await h.tick(400);
  assert.deepEqual(h.pasted.map(item => item.text), ['Send this again']);
  assert.deepEqual(h.written.map(item => item.text), ['\r']);
  assert.ok(h.view.records.some(entry => entry.queued && entry.text === 'Send this again' && entry.id !== 'q:retry'));
  h.remount();
  assert.deepEqual(pending().prompts.filter(pending().undelivered), []);
  assert.equal(storage.size, 2);
});

test('a queue receipt removes the stale card and keeps message order, while a withdrawn card is invisible', t => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const log = new ConversationLog(), timestamp = '2026-10-17T01:00:00Z';
  const feed = record => claudeConversation(log, { timestamp, ...record });
  log.put(readingEntry('active', 'assistant', 0, { text: 'active reply' }));
  feed({ type: 'queue-operation', operation: 'enqueue', content: 'TAKEN_UP_WITHOUT_REMOVE' });
  feed({ type: 'user', uuid: 'accepted', message: { content: 'TAKEN_UP_WITHOUT_REMOVE' } });
  feed({ type: 'assistant', uuid: 'next', message: { content: [{ type: 'text', text: 'worked on it' }] } });
  feed({ type: 'queue-operation', operation: 'enqueue', content: 'WITHDRAWN_SEND' });
  feed({ type: 'queue-operation', operation: 'popAll', content: 'WITHDRAWN_SEND' });
  const { state, render } = readingHarness(t, log.list);
  state.terminal.agent = 'claude'; state.terminal.codexActivity = 'idle'; state.terminal.taskTitle = 'A task';
  const html = render();
  assert.doesNotMatch(html, /is-queued|WITHDRAWN_SEND/);
  assert.equal((html.match(/TAKEN_UP_WITHOUT_REMOVE/g) || []).length, 2, 'once in its bubble, once quoted above the answer');
  assert.match(html, /class="reply-quote-text"[^>]*><span><b class="reply-quote-who">Me: <\/b>TAKEN_UP_WITHOUT_REMOVE<\/span>/);
  assert.ok(html.indexOf('active reply') < html.indexOf('TAKEN_UP_WITHOUT_REMOVE'));
  assert.ok(html.indexOf('TAKEN_UP_WITHOUT_REMOVE') < html.indexOf('worked on it'));
});

test('an expanded "!" card keeps its component state through rolling eviction and snapshot refreshes', t => {
  const { applyConversationPacket } = require('../src/features/reading/conversation-buffer.ts');
  // Retain hook state at React's keyed ancestry, so a changed parent or child key resets ToolGroup's open state.
  const instances = new Map(); let slots, cursor, decorations = null;
  const hooks = {
    useState(initial) { const index = cursor++; if (!Object.hasOwn(slots, index)) slots[index] = typeof initial === 'function' ? initial() : initial; const own = slots; return [own[index], value => { own[index] = typeof value === 'function' ? value(own[index]) : value; }]; },
    useRef(initial) { return hooks.useState(() => ({ current: initial }))[0]; },
    useMemo(make) { return make(); }, useContext() { return decorations; }, useEffect() {}, useLayoutEffect() {},
  };
  const run = (key, component, props) => { if (!instances.has(key)) instances.set(key, []); slots = instances.get(key); cursor = 0; return component(props); };
  const initial = Array.from({ length: 400 }, (_, index) => index === 398 ? readingTool('shell:visible-tool', 10) : readingEntry('a' + index, 'assistant', 9, { text: 'reply' }));
  const tail = require('../src/features/reading/useVisibleTail.ts');
  let count = 40;
  const { state, ReadingView } = readingHarness(t, applyConversationPacket([], { list: initial }), { react: hooks, ...noTeam,
    './useVisibleTail': { ...tail, useVisibleTail: grouped => tail.visibleTail(grouped, count) } });
  const props = { projectId: 'project', terminal: state.terminal, autoFocus: false, onShowTerminal() {}, onError() {}, onOpenLink() {} };
  const group = () => {
    const root = run('root', ReadingView, props); let found;
    const visit = (node, path = '') => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(child => visit(child, path)); return; }
      // A memoised turn is drawn through the component it wraps.
      const type = node.type?.$$typeof === Symbol.for('react.memo') ? node.type.type : node.type;
      const key = path + '/' + String(node.key ?? (typeof type === 'function' ? type.name : type));
      if (type?.name === 'ToolGroup') found = { key, node: run(key, type, node.props) };
      else if (['ConversationFeed', 'AgentTurnStep', 'StepsBlock'].includes(type?.name)) visit(run(key, type, node.props), key);
      else if (node.props?.value && 'start' in node.props.value) { const previous = decorations; decorations = node.props.value; visit(node.props.children, key); decorations = previous; }
      else visit(node.props?.children, key);
    };
    visit(root); return found;
  };
  const before = group();
  elements(before.node).find(element => element.type === 'button').props.onClick();
  assert.equal(elements(group().node).find(element => element.type === 'button').props['aria-expanded'], true);
  count = 80;
  assert.equal(group().key, before.key);
  assert.equal(elements(group().node).find(element => element.type === 'button').props['aria-expanded'], true);
  count = 40;
  for (let index = 400; index < 425; index++) {
    const entry = readingEntry('a' + index, 'assistant', 11, { text: 'next' });
    state.entries = applyConversationPacket(state.entries, index % 2 ? { list: [...state.entries, entry].slice(-400).map(entry => ({ ...entry })) } : { changes: [entry] });
    const after = group();
    assert.equal(state.entries.length, 400); assert.equal(after.key, before.key);
    assert.equal(elements(after.node).find(element => element.type === 'button').props['aria-expanded'], true);
    assert.ok(elements(after.node).some(element => element.type === 'ul'));
  }
});

test('unrelated user records cannot discard a stalled prompt; retries stay bounded and queued prompts never resend', async t => {
  const prompts = require('../src/features/reading/pending-prompts.ts');
  let clock = 30000, sequence = 0;
  t.mock.method(Date, 'now', () => clock);
  const records = [{ id: 'unrelated', role: 'user', text: 'DIFFERENT_MESSAGE', at: 2000 }], cancellations = [];
  let state = prompts.addPendingPrompt(prompts.createPendingPrompts('session'), 'lost', 'NEVER_DELIVERED', 1000);
  state = prompts.reconcilePendingPrompts(state, 'session', records, clock);
  const h = dictationHarness(t, {
    './useReadingConversation': { conversationKey: (id, session) => session, useReadingHistory: () => historySnapshot(records) },
    './usePendingPrompts': { usePendingPrompts: () => {
      state = prompts.reconcilePendingPrompts(state, 'session', records, clock);
      return { pending: state.prompts,
        echo(text, images, count, id = 'retry-' + ++sequence) { state = prompts.addPendingPrompt(state, id, text, clock, images, count); return id; },
        cancelEcho(id) { cancellations.push(id); state = prompts.removePendingPrompt(state, id); },
      };
    } },
  });
  h.props.terminal.codexActivity = 'idle';
  clock += 6000; await h.tick(6000);
  assert.deepEqual(h.pasted.map(item => item.text), ['NEVER_DELIVERED']);
  assert.deepEqual(cancellations, [], 'automatic retries retain their original message id');
  await h.tick(400); await h.tick(2000); await h.tick(1000);
  clock += 21000; h.render(); await h.tick(0);
  assert.equal(h.pasted.length, 2);
  await h.tick(400); await h.tick(2000); await h.tick(1000);
  clock += 21000; h.render(); await h.tick(0);
  assert.equal(h.pasted.length, 2, 'at most two automatic resends');
  assert.equal(state.prompts.length, 1, 'an undelivered prompt remains visible');
  const card = elements(h.tree()).find(element => element.props?.undelivered);
  assert.equal(card.props.undelivered(state.prompts[0]), true);
  records.push({ id: 'q', role: 'user', text: 'NEVER_DELIVERED', at: clock, queued: true });
  clock += 30000; h.render(); await h.tick(0);
  assert.equal(h.pasted.length, 2);
  assert.equal(elements(h.tree()).find(element => element.props?.queued).props.queued(state.prompts[0]), true);
  records.pop();
  state = prompts.addPendingPrompt(state, 'second-identical', 'NEVER_DELIVERED', clock - 21000);
  h.render(); await h.tick(0);
  assert.equal(h.pasted.length, 3, 'a second identical message in the same conversation has its own retries');
  await h.tick(400); await h.tick(2000); await h.tick(1000);
  h.props.terminal.sessionId = 'next-session';
  // The actual pending hook clears old-session echoes; give this new session its own stalled send.
  state = prompts.addPendingPrompt(prompts.createPendingPrompts('session'), 'new-send', 'NEVER_DELIVERED', clock - 21000);
  h.render(); await h.tick(0);
  assert.equal(h.pasted.length, 4, 'the previous session cannot exhaust the new session retry budget');
});

test('a matching text receipt cannot acknowledge missing pictures, and a later image update can', () => {
  const prompts = require('../src/features/reading/pending-prompts.ts');
  const state = prompts.addPendingPrompt(prompts.createPendingPrompts('session'), 'pictures', 'describe both', 1000, [], 2);
  const record = { id: 'receipt', role: 'user', text: 'describe both', at: 1100, images: ['one'] };
  assert.equal(prompts.reconcilePendingPrompts(state, 'session', [record], 1200), state);
  const expired = prompts.reconcilePendingPrompts(state, 'session', [record], 22000);
  assert.equal(expired.prompts.length, 1); assert.equal(expired.prompts[0].sending, false);
  assert.ok(!expired.seen.includes(record.id));
  record.images.push('two');
  assert.equal(prompts.reconcilePendingPrompts(expired, 'session', [record], 23000).prompts.length, 0);
});

test('an image-only send has a pending receipt until the transcript carries its image', () => {
  const prompts = require('../src/features/reading/pending-prompts.ts');
  const state = prompts.addPendingPrompt(prompts.createPendingPrompts('session'), 'picture-only', '', 1000, [], 1);
  assert.equal(state.prompts.length, 1);
  assert.equal(prompts.reconcilePendingPrompts(state, 'session', [{ id: 'image', role: 'user', text: '', at: 1100, images: ['one'] }], 1200).prompts.length, 0);
});

test('an unconfirmed image receipt stays visible and cannot retry or resend as text only', async t => {
  const prompts = require('../src/features/reading/pending-prompts.ts');
  let clock = 30000;
  t.mock.method(Date, 'now', () => clock);
  const records = [{ id: 'text-only', role: 'user', text: 'describe this', at: 1100 }], errors = [];
  let state = prompts.addPendingPrompt(prompts.createPendingPrompts('session'), 'image-send', 'describe this', 1000, ['picture']);
  const h = dictationHarness(t, {
    './useReadingConversation': { useReadingHistory: () => historySnapshot(records) },
    './usePendingPrompts': { usePendingPrompts: () => {
      state = prompts.reconcilePendingPrompts(state, 'session', records, clock);
      return { pending: state.prompts, echo: () => assert.fail('image receipt was resent'), cancelEcho: () => assert.fail('image receipt was discarded') };
    } },
  });
  h.props.onError = error => errors.push(error);
  clock += 6000; await h.tick(6000);
  assert.deepEqual(h.pasted, []); assert.equal(state.prompts.length, 1);
  const card = elements(h.tree()).find(element => element.props?.undelivered);
  assert.equal(card.props.undelivered(state.prompts[0]), true);
  card.props.onResend(state.prompts[0]);
  assert.equal(errors.length, 1); assert.deepEqual(h.pasted, []);
  assert.match(errors[0], /Image delivery is unconfirmed\..*Check the conversation/);
});

test('an unconfirmed image receipt advises checking the conversation instead of removing a composer picture', () => {
  const { PendingPromptEntries } = loadUI('features/reading/PendingPromptEntries.tsx', { './Markdown': { Markdown: ({ text }) => text } });
  const html = renderToStaticMarkup(React.createElement(PendingPromptEntries, {
    prompts: [{ id: 'pending-image', role: 'user', text: 'describe', at: 1000, sending: false, imageCount: 1 }], undelivered: () => true,
  }));
  assert.match(html, /Image delivery is unconfirmed\./);
  assert.doesNotMatch(html, /Check and remove this image|Remove it here|Resend/);
  // The terminal it points to is one click away.
  const opened = [], prompt = { id: 'pending-image', role: 'user', text: 'describe', at: 1000, sending: false, imageCount: 1 };
  const { PendingPromptEntries: Entries } = loadUI('features/reading/PendingPromptEntries.tsx', { './Markdown': { Markdown: ({ text }) => text } });
  const button = elements(Entries({ prompts: [prompt], undelivered: () => true, onOpenTerminal: () => opened.push(true) }))
    .find(element => element.type === 'button' && element.props.children === en['打开终端小窗']);
  button.props.onClick(); assert.deepEqual(opened, [true]);
});

// A CLI input that turns a paste holding only picture paths into attachments ([Image #N]), as a separately started Claude
// Code 2.1.333 did on 2026-12-01 (bare, quoted and several paths; a path pasted with words stays words). attach: 'accept'
// makes the chips, 'text' keeps the paths as words, 'ignore' shows nothing, 'defer' waits for acceptPaste().
let imageComposerSequence = 0;
// modules: more module stand-ins (the @ hook, a reader of the picture itself).
function imageComposerHarness(t, agent, { decode = file => Promise.resolve(file.preview), remote = false, attach = 'accept', agentVersion, folder, modules = {} } = {}) {
  let text = '', next = 0, heldScreen = null, overriddenRows;
  const attached = [], waiting = [];
  const rows = () => composerRows(agent, 'idle', heldScreen ?? text);
  const frame = () => overriddenRows === null ? null : ({ rows: overriddenRows ?? rows(), agentVersion, observedAgentVersion: agentVersion });
  const h = dictationHarness(t, {
    './terminal-screen': { useScreen: frame, readScreen: frame },
    './agent-screen': { parseAgentScreen }, './image-thumbnail': { ...require('../src/shared/image-thumbnail.ts'), thumbnail: decode },
    ...modules,
  });
  h.props.terminal.agent = agent; h.props.remote = remote;
  const where = folder ?? `${remote ? '/remote' : '/profile/attachments'}/paste-${++imageComposerSequence}`, picturePath = image => `${where}/image-${image}.png`;
  const saved = new Map(), saves = [];
  window.agentrix.saveImage = async (id, bytes, type) => {
    const image = new Uint8Array(bytes)[0];
    saves.push({ id, bytes: [...new Uint8Array(bytes)], type }); saved.set(picturePath(image), image);
    return { ok: true, value: picturePath(image) };
  };
  const chip = paths => {
    for (const path of paths) {
      const number = agent === 'claude' ? ++next : attached.length + 1;
      attached.push({ number, image: saved.get(path) }); text += `${text ? ' ' : ''}[Image #${number}]`;
    }
  };
  window.agentrix.writeTerminal = (id, keys) => {
    h.written.push({ id, text: keys });
    if (keys === '\x15') { text = ''; attached.length = 0; return; }
    assert.equal(keys, '\r', 'a picture is never pasted, moved or deleted with keys');
    h.received = { text, images: attached.map(image => image.image) }; text = ''; attached.length = 0;
  };
  window.agentrix.pasteTerminal = async (id, value, session) => {
    h.pasted.push({ id, text: value });
    const paths = value.match(/"[^"]+"|\S+/g)?.map(path => path.replace(/^"|"$/g, '')) ?? [];
    if (paths.length && paths.every(path => saved.has(path)) && attach !== 'text') {
      if (attach === 'accept') chip(paths);
      if (attach === 'defer') waiting.push(paths);
      return { ok: true };
    }
    text += value;
    require('../src/features/terminal/terminal-screen.ts').recordScreenPaste(id, session, value, true);
    return { ok: true };
  };
  const previews = () => elements(h.tree()).find(element => element.props.onRemove && element.props.images);
  return Object.assign(h, {
    picturePath, saves,
    previews: () => previews()?.props.images ?? [],
    remove(index) { h.render(); previews().props.onRemove(index); h.render(); },
    acceptPaste() { assert.ok(waiting.length); chip(waiting.shift()); h.render(); },
    async paste(image, file = { size: 1, type: 'image/png', preview: `data:image/png;base64,${image}`, arrayBuffer: async () => new Uint8Array([image]).buffer }) {
      h.render().props.onPaste({ preventDefault() {}, clipboardData: { getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
      await h.tick(0);
    },
    // Until Send writes the words and the Enter, every tick lets one more step of the send run.
    async settle(steps = 3) { for (let step = 0; step < steps; step++) await h.tick(0); await h.tick(80); await h.tick(400); },
    native: () => ({ text, images: attached.map(image => image.image) }),
    editNative(value) { text = value; },
    holdScreen() { heldScreen = text; },
    releaseScreen() { heldScreen = null; },
    setScreen(rows) { overriddenRows = rows; h.render(); },
  });
}

const thumbnails = images => images.map(image => `data:image/png;base64,${image}`);

for (const [agent, versions] of [['claude', ['2.1.312', '2.1.332', '2.1.333', '9.0.0']], ['codex', ['0.165.0', '0.170.0']]]) {
  for (const agentVersion of versions) test(`${agent} ${agentVersion}: removing a picture is local, with no key and no notice, and the others still go`, async t => {
    const h = imageComposerHarness(t, agent, { agentVersion });
    for (const image of [1, 2, 3]) await h.paste(image);
    h.edit('keep these words'); h.remove(1);
    assert.deepEqual(h.previews(), thumbnails([1, 3])); assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
    assert.equal(h.node.value, 'keep these words'); assert.equal(document.activeElement, h.node);
    h.press('Enter'); await h.settle();
    assert.deepEqual(h.pasted.map(item => item.text), [`${h.picturePath(1)} ${h.picturePath(3)}`, 'keep these words']);
    assert.deepEqual(h.received.images, [1, 3]); assert.ok(h.received.text.endsWith('keep these words'));
    assert.deepEqual(h.echoed, [{ text: 'keep these words', images: thumbnails([1, 3]) }]);
    assert.deepEqual(h.written.map(item => item.text), ['\r']); assert.equal(h.previews().length, 0); assert.equal(h.node.value, '');
  });
}

for (const agent of ['claude', 'codex']) {
  test(agent + ': a pasted picture waits in the box as a saved file, and nothing reaches the CLI before Send, even under a dialog', async t => {
    const h = imageComposerHarness(t, agent, { decode: () => new Promise(() => {}) });
    await h.paste(1);
    h.setScreen(['Settings', 'Esc to close']); await h.paste(2); h.setScreen(undefined);
    assert.deepEqual(h.previews(), ['', '']);
    assert.deepEqual(h.saves.map(save => save.bytes), [[1], [2]]); assert.deepEqual(h.saves.map(save => save.type), ['image/png', 'image/png']);
    await h.tick(3000);
    assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []); assert.deepEqual(h.native(), { text: '', images: [] });
  });

  test(agent + ': Send pastes the picture paths alone, waits for the attachments, then pastes the words and presses Enter once', async t => {
    const h = imageComposerHarness(t, agent, { attach: 'defer' });
    for (const image of [1, 2]) await h.paste(image);
    h.edit('describe both'); h.press('Enter'); await h.tick(0); await h.tick(0);
    assert.deepEqual(h.pasted.map(item => item.text), [`${h.picturePath(1)} ${h.picturePath(2)}`]);
    await h.tick(80); assert.equal(h.pasted.length, 1, 'the words wait for the attachments');
    h.acceptPaste(); await h.tick(80); await h.tick(400);
    assert.deepEqual(h.pasted.map(item => item.text).slice(1), ['describe both']);
    assert.deepEqual(h.received.images, [1, 2]); assert.deepEqual(h.written.map(item => item.text), ['\r']);
    assert.equal(h.previews().length, 0); assert.equal(h.node.value, '');
  });

  test(agent + ': pictures alone are sent as attachments with no words', async t => {
    const h = imageComposerHarness(t, agent);
    await h.paste(1); h.press('Enter'); await h.settle();
    assert.deepEqual(h.pasted.map(item => item.text), [h.picturePath(1)]);
    assert.deepEqual(h.received, { text: '[Image #1]', images: [1] }); assert.deepEqual(h.echoed, [{ text: '', images: thumbnails([1]) }]);
  });

  // @ a role with pictures: main's room takes each picture whole (the file itself, not its thumbnail), and the box lets go of nothing until it answered.
  const mentionImages = (t, sequence) => {
    let mention;
    const h = imageComposerHarness(t, agent, { modules: {
      './useMentions': { useMentions: options => { mention = options; return { open: false, keys: () => false }; } },
      './image-thumbnail': { thumbnail: file => Promise.resolve(file.preview), dataUrl: file => file.whole ? Promise.resolve(file.whole) : Promise.reject(new Error('unreadable')) },
    } });
    const talks = [], errors = [], person = (seat, name, extra) => ({ seat, name, model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription', ...extra });
    h.props.onError = message => errors.push(message); h.props.terminal.id = `room-pictures-${sequence}-${agent}`; h.render();
    const picture = (image, type = 'image/png') => ({ size: 1, type, preview: `data:image/png;base64,${image}`, whole: `data:${type};base64,whole${image}`,
      arrayBuffer: async () => new Uint8Array([image]).buffer });
    return Object.assign(h, { talks, errors, picture, lead: person('lead', '总指挥', { lead: true }), backend: person('backend', '后端'),
      mark(targets) { mention.onTargets(targets); h.render(); }, marks: () => mention.targets.map(target => target.seat) });
  };

  test(agent + ': @ a role with pictures sends each picture whole; a refusal keeps the words, pictures and mark, a receipt lets go of them', async t => {
    const h = mentionImages(t, 1), { roomSent } = require('../src/features/reading/room-mentions.ts');
    let answer = { ok: false, error: '这个角色收不了图片：原图合计超过 1.5 MB。' };
    window.agentrix.room = { send: async (...args) => { h.talks.push(args); return answer; } };
    for (const image of [1, 2]) await h.paste(image, h.picture(image, image === 2 ? 'image/jpeg' : 'image/png'));
    h.mark([h.backend]); h.edit('look at these'); h.press('Enter'); await h.settle();
    assert.deepEqual(h.talks.map(args => args[2]), [{ text: 'look at these', images: ['data:image/png;base64,whole1', 'data:image/jpeg;base64,whole2'],
      targets: [{ seat: 'backend' }] }], 'the pictures themselves go in the request');
    assert.deepEqual([h.node.value, h.marks(), h.previews(), h.errors], ['look at these', ['backend'], thumbnails([1, 2]), ['这个角色收不了图片：原图合计超过 1.5 MB。']],
      'main’s reason is said as it came, and nothing is lost');
    assert.deepEqual([h.pasted, h.written], [[], []], 'nothing reaches the lead’s terminal');

    answer = { ok: true, value: { messageId: 'm1', deliveries: [{ target: { seat: 'backend' }, runId: 'r-b', status: 'delivered' }] } };
    h.press('Enter'); await h.settle();
    assert.equal(h.talks.length, 2); assert.deepEqual(h.talks[1][2].images, ['data:image/png;base64,whole1', 'data:image/jpeg;base64,whole2']);
    assert.deepEqual([h.node.value, h.marks(), h.previews()], ['', [], []], 'once main took it the box lets go');
    assert.deepEqual(roomSent(h.props.terminal.id).map(message => [message.text, message.images.length, message.deliveries.map(item => item.status)]),
      [['look at these', 2, ['delivered']]], 'the bubble shows the pictures and the receipt');
  });

  test(agent + ': a picture a role cannot take is said before anything is sent, and the box keeps everything', async t => {
    const h = mentionImages(t, 2);
    window.agentrix.room = { send: async (...args) => { h.talks.push(args); return { ok: true, value: { messageId: 'm', deliveries: [] } }; } };
    await h.paste(1, h.picture(1, 'image/gif'));
    h.mark([h.backend]); h.edit('a gif'); h.press('Enter'); await h.settle();
    assert.deepEqual([h.talks, h.node.value, h.marks(), h.previews().length], [[], 'a gif', ['backend'], 1]);
    assert.match(h.errors[0], /PNG.{1,3}JPEG.{1,4}WebP/);
  });

  test(agent + ': the lead and a role marked together both get the pictures of the one batch the Enter took', async t => {
    const h = mentionImages(t, 3);
    window.agentrix.room = { send: async (...args) => { h.talks.push(args); return { ok: true, value: { messageId: 'm3', deliveries: [
      { target: { seat: 'backend' }, runId: null, status: 'started' }] } }; } };
    await h.paste(1, h.picture(1));
    h.mark([h.lead, h.backend]); h.edit('both of you'); h.press('Enter'); await h.settle(); await h.settle();
    assert.deepEqual(h.talks.map(args => args[2]), [{ text: 'both of you', images: ['data:image/png;base64,whole1'], targets: [{ seat: 'backend' }], withLead: true }],
      'the role gets the picture');
    assert.deepEqual(h.pasted.map(item => item.text), [h.picturePath(1), '@总指挥 @后端 both of you'], 'the lead gets the same picture, then the words');
    assert.deepEqual(h.received.images, [1]);
    assert.deepEqual([h.previews(), h.node.value, h.errors], [[], '', []], 'one send lets go of the batch once');
  });

  test(agent + ': a CLI that keeps the paths as words still sends them, with the words after', async t => {
    const h = imageComposerHarness(t, agent, { attach: 'text' });
    await h.paste(1); h.edit('what colour'); h.press('Enter'); await h.settle();
    assert.equal(h.received.text, `${h.picturePath(1)}what colour`); assert.equal(h.previews().length, 0);
  });

  test(agent + ': a path with spaces is pasted quoted, as one picture', async t => {
    const h = imageComposerHarness(t, agent, { folder: '/home/a user/attachments' });
    await h.paste(1); h.press('Enter'); await h.settle();
    assert.deepEqual(h.pasted.map(item => item.text), [`"${h.picturePath(1)}"`]); assert.deepEqual(h.received.images, [1]);
  });

  test(agent + ': a CLI that never shows the pictures leaves pictures and words in the box with one plain sentence', async t => {
    const h = imageComposerHarness(t, agent, { attach: 'ignore' }), errors = [];
    h.props.onError = error => errors.push(error);
    await h.paste(1); h.edit('describe this'); h.press('Enter'); await h.tick(0);
    for (let waited = 0; waited < 5200; waited += 80) await h.tick(80);
    assert.deepEqual(h.pasted.map(item => item.text), [h.picturePath(1)]); assert.equal(h.received, undefined);
    assert.equal(h.node.value, 'describe this'); assert.equal(h.previews().length, 1);
    assert.equal(errors.length, 1); assert.match(errors[0], /^The pictures did not reach .*still here/);
    assert.ok(h.written.every(({ text }) => text !== '\r'));
    // The CLI took the pasted paths without drawing them: they are cleared all the same, or they would lead the next
    // line typed into it (and main's record of that line).
    assert.deepEqual(h.written.map(item => item.text), ['\x15'], 'what the send pasted is cleared even when the CLI never drew it');
  });

  test(agent + ': a failed word paste keeps pictures and words here and clears what it put in the CLI input', async t => {
    const h = imageComposerHarness(t, agent), errors = [], paste = window.agentrix.pasteTerminal;
    h.props.onError = error => errors.push(error);
    window.agentrix.pasteTerminal = async (id, value, session) => value === 'keep both' ? { ok: false, error: 'message paste failed' } : paste(id, value, session);
    await h.paste(1); h.edit('keep both'); h.press('Enter'); await h.settle();
    assert.equal(h.node.value, 'keep both'); assert.equal(h.previews().length, 1); assert.equal(h.received, undefined);
    assert.equal(errors.length, 1); assert.match(errors[0], /did not reach/);
    assert.deepEqual(h.native(), { text: '', images: [] }); assert.deepEqual(h.written.map(item => item.text), ['\x15']);
    h.press('Enter'); await h.settle();
    assert.equal(h.received, undefined, 'the same refusal again'); assert.equal(h.previews().length, 1);
  });

  test(agent + ': attachments lost before Enter keep the pictures and words here, unsent', async t => {
    const h = imageComposerHarness(t, agent), errors = [];
    h.props.onError = error => errors.push(error);
    await h.paste(1); h.edit('keep this picture'); h.press('Enter'); await h.tick(0); await h.tick(0);
    h.editNative('keep this picture'); await h.tick(400); await h.tick(80);
    assert.equal(h.received, undefined); assert.equal(h.previews().length, 1);
    assert.equal(h.node.value, 'keep this picture'); assert.equal(errors.length, 1);
  });

  test(agent + ': words already in the CLI input that are not ours are cleared before the pictures go', async t => {
    const h = imageComposerHarness(t, agent);
    h.editNative('left over after interruption'); await h.paste(1);
    h.edit('new words'); h.press('Enter'); await h.settle(4);
    assert.equal(h.written[0].text, '\x15');
    assert.deepEqual(h.pasted.map(item => item.text), [h.picturePath(1), 'new words']);
    assert.deepEqual(h.received.images, [1]); assert.ok(h.received.text.endsWith('new words'));
  });

  test(agent + ': waiting for the attachments sends nothing more after session A to B to A', async t => {
    const h = imageComposerHarness(t, agent, { attach: 'defer' });
    await h.paste(1); h.edit('cancel this send'); h.press('Enter'); await h.tick(0); await h.tick(0);
    h.props.terminal.sessionId = 'B'; h.render(); h.props.terminal.sessionId = 'session'; h.render();
    h.acceptPaste(); await h.tick(80); await h.tick(400); await h.tick(1000);
    assert.deepEqual(h.pasted.map(item => item.text), [h.picturePath(1)]); assert.deepEqual(h.written, []); assert.equal(h.received, undefined);
  });

  for (const change of ['split blur', 'popup close']) for (const action of ['send', 'remove']) {
    test(`${agent}: a staged picture survives ${change} and can still ${action}`, async t => {
      const h = imageComposerHarness(t, agent);
      await h.paste(1); h.edit('keep this picture');
      if (change === 'split blur') { h.props.active = false; h.render(); h.props.active = true; h.render(); }
      else {
        h.setScreen(['Settings', 'Esc to close']); await h.tick(3000);
        assert.ok(h.popup()); h.popup().props.onClose(); h.render(); h.setScreen(undefined);
      }
      if (action === 'send') { h.press('Enter'); await h.settle(); assert.deepEqual(h.received.images, [1]); }
      else { h.remove(0); assert.equal(h.previews().length, 0); assert.deepEqual(h.written, []); }
    });
  }

  test(agent + ': a dialog preserves staged pictures and the draft until the owner returns to input', async t => {
    const h = imageComposerHarness(t, agent), errors = [];
    h.props.onError = error => errors.push(error);
    await h.paste(1); h.edit('keep this message');
    h.setScreen(['Settings', 'Esc to close']); await h.tick(3000); assert.ok(h.popup()); assert.equal(h.popup().props.focus, false);
    h.press('Enter'); await h.tick(1000); assert.equal(h.node.value, 'keep this message'); assert.equal(h.previews().length, 1);
    assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []); assert.equal(errors.length, 1);
    h.popup().props.onClose(); h.render(); h.setScreen(undefined); h.press('Enter'); await h.settle();
    assert.deepEqual(h.received.images, [1]);
  });

  test(agent + ': a message sent again from elsewhere leaves the pictures for the owner’s own message', async t => {
    const h = imageComposerHarness(t, agent);
    await h.paste(1); h.edit('my picture message'); h.command('another task'); await h.settle(); await h.tick(3000);
    assert.deepEqual(h.received, { text: 'another task', images: [] });
    assert.equal(h.previews().length, 1); assert.equal(h.node.value, 'my picture message');
    h.press('Enter'); await h.settle();
    assert.deepEqual(h.received.images, [1]); assert.ok(h.received.text.endsWith('my picture message'));
  });

  test(agent + ': a command cannot carry the pictures; they wait for an ordinary message', async t => {
    const h = imageComposerHarness(t, agent), errors = [];
    h.props.onError = error => errors.push(error);
    await h.paste(1); h.edit('/status'); h.press('Enter'); await h.settle();
    assert.equal(errors.length, 1); assert.match(errors[0], /before sending this message\./);
    assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []); assert.equal(h.previews().length, 1);
  });

  test(agent + ': the four-picture limit refuses a fifth with the reason', async t => {
    const h = imageComposerHarness(t, agent), errors = [];
    h.props.onError = message => errors.push(message);
    for (const image of [1, 2, 3, 4, 5]) await h.paste(image);
    assert.equal(h.previews().length, 4); assert.equal(errors.length, 1); assert.equal(h.saves.length, 4);
  });

  test(agent + ': removing the last picture clears the attachment count and disables an empty send', async t => {
    const h = imageComposerHarness(t, agent);
    await h.paste(1); h.remove(0);
    assert.ok(!elements(h.tree()).some(element => element.props.className === 'reading-attachments'));
    assert.equal(elements(h.tree()).find(element => element.props.className === 'icon-button reading-send').props.disabled, true);
  });

  test(agent + ': a slow or removed preview cannot reorder pictures or reappear when decoding finishes', async t => {
    const decoding = new Map();
    const h = imageComposerHarness(t, agent, { decode: file => new Promise(resolve => decoding.set(file.preview, resolve)) });
    for (const image of [1, 2, 3]) await h.paste(image);
    decoding.get('data:image/png;base64,3')('data:image/png;base64,3'); await h.tick(0);
    assert.deepEqual(h.previews(), ['', '', 'data:image/png;base64,3']);
    h.remove(1);
    for (const image of [2, 1]) decoding.get(`data:image/png;base64,${image}`)(`data:image/png;base64,${image}`);
    await h.tick(0);
    assert.deepEqual(h.previews(), thumbnails([1, 3]));
    h.press('Enter'); await h.settle();
    assert.deepEqual(h.received.images, [1, 3]);
  });

  test(agent + ': a pending SSH upload survives split blur and still sends its path', async t => {
    const h = imageComposerHarness(t, agent, { remote: true });
    let finish;
    const save = window.agentrix.saveImage;
    window.agentrix.saveImage = (...args) => new Promise(resolve => { finish = () => resolve(save(...args)); });
    await h.paste(1); h.props.active = false; h.render(); h.props.active = true; h.render();
    finish(); await h.tick(0);
    h.edit('keep the upload'); h.press('Enter'); await h.settle();
    assert.deepEqual(h.pasted.map(item => item.text), [h.picturePath(1), 'keep the upload']); assert.deepEqual(h.received.images, [1]);
  });

  test(agent + ': SSH Send waits for pending uploads and keeps their paste order', async t => {
    const h = imageComposerHarness(t, agent, { remote: true }), uploads = new Map(), save = window.agentrix.saveImage;
    window.agentrix.saveImage = (id, bytes, type) => new Promise(resolve => uploads.set(new Uint8Array(bytes)[0], () => resolve(save(id, bytes, type))));
    for (const image of [1, 2]) await h.paste(image);
    h.edit('describe both'); h.press('Enter'); await h.tick(0);
    assert.deepEqual(h.pasted, []); assert.deepEqual(h.echoed, []);
    uploads.get(2)(); await h.tick(0);
    assert.deepEqual(h.pasted, []);
    uploads.get(1)(); await h.settle();
    assert.deepEqual(h.pasted.map(item => item.text), [`${h.picturePath(1)} ${h.picturePath(2)}`, 'describe both']);
    assert.deepEqual(h.received.images, [1, 2]); assert.equal(h.previews().length, 0);
  });

  test(agent + ': SSH upload failure preserves the picture and text instead of sending text alone', async t => {
    const h = imageComposerHarness(t, agent, { remote: true }), errors = [];
    h.props.onError = error => errors.push(error);
    let finish;
    window.agentrix.saveImage = () => new Promise(resolve => { finish = resolve; });
    await h.paste(1); h.edit('keep this upload'); h.press('Enter'); await h.tick(0);
    finish({ ok: false, error: 'upload failed' }); await h.tick(0); await h.tick(1000);
    assert.deepEqual(h.pasted, []); assert.deepEqual(h.echoed, []); assert.equal(h.received, undefined);
    assert.equal(h.node.value, 'keep this upload'); assert.equal(h.previews().length, 1);
    assert.ok(errors.includes('upload failed'));
  });

  test(agent + ': removing a pending SSH picture prevents a late upload from reviving it', async t => {
    const h = imageComposerHarness(t, agent, { remote: true });
    let finish;
    window.agentrix.saveImage = () => new Promise(resolve => { finish = resolve; });
    await h.paste(1); assert.equal(h.previews().length, 1); h.remove(0);
    finish({ ok: true, value: h.picturePath(1) }); await h.tick(0);
    assert.equal(h.previews().length, 0);
    h.edit('words only'); h.press('Enter'); await h.tick(0);
    assert.deepEqual(h.pasted.map(item => item.text), ['words only']);
  });

  test(agent + ': an SSH thumbnail decoded after submission still decorates its recorded remote path', async t => {
    let decode;
    const h = imageComposerHarness(t, agent, { remote: true, decode: () => new Promise(resolve => { decode = resolve; }) });
    await h.paste(1); h.edit('describe'); h.press('Enter'); await h.settle();
    assert.equal(h.previews().length, 0);
    decode('data:image/png;base64,late'); await h.tick(0);
    assert.deepEqual(require('../src/features/reading/pasted-pictures.ts').withPictures(h.picturePath(1)).images, ['data:image/png;base64,late']);
  });

  for (const change of ['session', 'selection', 'unmount']) test(`${agent}: pending SSH upload is cancelled by ${change} without late submission`, async t => {
    const h = imageComposerHarness(t, agent, { remote: true });
    let finish;
    window.agentrix.saveImage = () => new Promise(resolve => { finish = resolve; });
    await h.paste(1); h.edit('cancel upload send'); h.press('Enter'); await h.tick(0);
    if (change === 'session') { h.props.terminal.sessionId = 'B'; h.render(); h.props.terminal.sessionId = 'session'; h.render(); }
    if (change === 'selection') { h.props.active = false; h.render(); h.props.active = true; h.render(); }
    if (change === 'unmount') h.unmount();
    finish({ ok: true, value: h.picturePath(1) }); await h.tick(0); await h.tick(400); await h.tick(1000);
    assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []); assert.deepEqual(h.echoed, []);
  });
}

test('an older live CLI directs the reader to the terminal and disables its composer', t => {
  const rows = composerRows('codex');
  const h = dictationHarness(t, {
    './terminal-screen': { useScreen: () => ({ rows, agentVersion: '0.160.0' }) },
    './agent-screen': { parseAgentScreen },
  });
  h.props.terminal.agent = 'codex';
  h.props.onNewTerminal = () => {};
  assert.equal(h.render().props.disabled, true);
  const notice = elements(h.tree()).find(element => element.type?.name === 'CliNotice');
  assert.match(notice.props.text, /cannot read the screen of this Codex version/, 'one plain sentence says why the box is off');
  assert.equal(typeof notice.props.onOpenTerminal, 'function'); assert.equal(notice.props.onNewTerminal, h.props.onNewTerminal);
});

test('no reading-view notice sends the owner to the terminal without a way there', () => {
  const sources = ['ReadingView.tsx', 'cli-input.ts'].map(name => fs.readFileSync(path.join(__dirname, '../src/features/reading', name), 'utf8')).join('\n');
  assert.doesNotMatch(sources, /请到终端里操作|请在终端中检查并移除|请检查终端中是否还留有图片/);
  assert.equal(en['请到终端里操作'], undefined);
});

// Exercise the smoke's real fixture builder and console frames without compiling or launching the Windows program.
function completionFixtureRows(withInput) {
  const { completionFixtureSource } = require('../scripts/completion-smoke-fixture.cjs');
  const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/restore-codex.cs'), 'utf8');
  const source = withInput ? completionFixtureSource(fixture) : fixture;
  return [...source.matchAll(/Console\.WriteLine\(("(?:\\.|[^"\\])*")\);/g)].flatMap(match => JSON.parse(match[1]).split(/\r?\n/));
}

for (const withInput of [false, true]) test(`completion smoke: the exact four-byte PNG is saved as it is and waits in the box (${withInput ? 'live input' : 'no input yet'})`, async t => {
  const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
  const globals = ['createImageBitmap', 'FileReader'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  globalThis.createImageBitmap = async () => { throw new Error('Invalid PNG'); };
  globalThis.FileReader = class { readAsDataURL(image) { image.arrayBuffer().then(bytes => { this.result = `data:${image.type};base64,${Buffer.from(bytes).toString('base64')}`; this.onload(); }); } };
  t.after(() => { for (const [key, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const h = imageComposerHarness(t, 'claude', { decode: require('../src/shared/image-thumbnail.ts').thumbnail });
  h.setScreen(completionFixtureRows(withInput)); await h.paste(1, file); await h.tick(0); await h.tick(0);
  assert.deepEqual(h.saves.map(save => save.bytes), [[137, 80, 78, 71]]);
  assert.deepEqual(h.previews(), ['data:image/png;base64,iVBORw==']);
  assert.ok(elements(h.tree()).some(element => element.props.className === 'reading-attachments'));
  assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []); assert.deepEqual(h.echoed, []);
});

test('composer thumbnails each have the decision page remove label and 12px bold X, while message pictures only zoom', () => {
  const removed = [], opened = [];
  const { UserImages } = loadUI('features/reading/PendingPromptEntries.tsx', { './Markdown': { Markdown: ({ text }) => text }, './file-popup': { showPopup: picture => opened.push(picture) } });
  const images = ['data:image/png;base64,one', 'data:image/png;base64,two', 'data:image/png;base64,three'];
  const tree = UserImages({ images, onRemove: index => removed.push(index) }), nodes = elements(tree);
  const buttons = nodes.filter(element => element.props.className === 'reading-user-image-remove');
  assert.equal(buttons.length, 3);
  for (const button of buttons) {
    assert.equal(button.props['aria-label'], en['移除这张图片']);
    assert.equal(button.props.children.props.size, 12); assert.equal(button.props.children.props.weight, 'bold');
  }
  buttons[1].props.onClick(); assert.deepEqual(removed, [1]); assert.deepEqual(opened, []);
  nodes.find(element => element.props.className === 'reading-user-image-zoom').props.onClick();
  assert.equal(opened[0].src, images[0]);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(UserImages, { images })), /reading-user-image-remove|Remove this picture/);
});

for (const agent of ['claude', 'codex']) {
  test(agent + ': a text-only send clears immediately while the terminal still holds a leftover draft', async t => {
    const h = imageComposerHarness(t, agent);
    h.editNative('old native draft'); h.edit('first message'); h.press('Enter');
    assert.equal(h.node.value, ''); assert.deepEqual(h.pasted, []);
    h.edit('second message'); await h.tick(80); await h.tick(400);
    assert.equal(h.node.value, 'second message');
    assert.deepEqual(h.pasted.map(item => item.text), ['first message']);
  });

  test(agent + ': a text-only send clears immediately while pasteTerminal is pending', async t => {
    const h = imageComposerHarness(t, agent);
    let finish;
    window.agentrix.pasteTerminal = () => new Promise(resolve => { finish = resolve; });
    h.edit('first message'); h.press('Enter');
    assert.equal(h.node.value, ''); h.edit('second message');
    finish({ ok: true }); await h.tick(0); await h.tick(400);
    assert.equal(h.node.value, 'second message');
  });

  for (const activity of ['idle', 'working', 'shell']) {
    for (const picture of ['none', 'ready', 'loading']) {
      test(`${agent}: a ${picture} picture and message send while ${activity} without opening the popup`, async t => {
        let draft = '';
        const actions = [], received = [], shot = '/profile/attachments/shot.png';
        const h = dictationHarness(t, {
          './terminal-screen': { useScreen: () => ({ rows: composerRows(agent, activity, draft) }), readScreen: () => ({ rows: composerRows(agent, activity, draft) }) },
          './agent-screen': { parseAgentScreen },
          './image-thumbnail': { thumbnail: () => picture === 'loading' ? new Promise(() => {}) : Promise.resolve('data:image/png;base64,picture') },
        });
        h.props.terminal.agent = agent; h.props.terminal.codexActivity = activity === 'idle' ? 'idle' : 'working';
        window.agentrix.saveImage = async () => ({ ok: true, value: shot });
        window.agentrix.writeTerminal = (id, key) => {
          assert.equal(id, h.props.terminal.id); actions.push(key);
          if (key === '\r') { received.push(draft); draft = ''; }
        };
        window.agentrix.pasteTerminal = async (id, text, sessionId) => {
          assert.equal(id, h.props.terminal.id); assert.equal(sessionId, h.props.terminal.sessionId);
          actions.push(text); draft += text === shot ? '[Image #1]' : text;
          require('../src/features/terminal/terminal-screen.ts').recordScreenPaste(id, sessionId, text, true);
          return { ok: true };
        };
        assert.equal(h.render().props.disabled, false);
        if (picture !== 'none') {
          const file = { size: 1, arrayBuffer: async () => new ArrayBuffer(1) };
          h.render().props.onPaste({ preventDefault() {}, clipboardData: { getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
          await h.tick(0);
          assert.equal(draft, '', 'the picture waits in the box');
        }
        h.edit('next message'); h.press('Enter'); await h.tick(0); await h.tick(0);
        assert.equal(h.popup(), undefined); assert.equal(h.node.value, '');
        assert.equal(draft, (picture === 'none' ? '' : '[Image #1]') + 'next message');
        await h.tick(399); assert.deepEqual(received, []);
        await h.tick(1); await h.tick(700); await h.tick(3000);
        assert.deepEqual(actions, [...(picture === 'none' ? [] : [shot]), 'next message', '\r']);
        assert.deepEqual(received, [(picture === 'none' ? '' : '[Image #1]') + 'next message']);
        assert.deepEqual(h.echoed, [{ text: 'next message', images: picture === 'ready' ? ['data:image/png;base64,picture'] : [] }]);
        assert.equal(h.popup(), undefined);
      });
    }
  }

  test(agent + ': a message already left with a picture retries Enter without clearing or pasting again', async t => {
    let draft = '[Image #1] next message';
    const h = dictationHarness(t, {
      './terminal-screen': { useScreen: () => ({ rows: composerRows(agent, 'idle', draft) }), readScreen: () => ({ rows: composerRows(agent, 'idle', draft) }) },
      './agent-screen': { parseAgentScreen },
    });
    h.props.terminal.agent = agent;
    window.agentrix.writeTerminal = (id, key) => {
      h.written.push({ id, text: key });
      assert.equal(draft, '[Image #1] next message');
      if (h.written.length === 2) draft = '';
    };
    h.edit('next message'); h.press('Enter'); await h.tick(0);
    assert.deepEqual(h.written.map(item => item.text), ['\r']);
    await h.tick(700); await h.tick(700); await h.tick(3000);
    assert.deepEqual(h.written.map(item => item.text), ['\r', '\r']);
    assert.deepEqual(h.pasted, []); assert.equal(h.popup(), undefined);
  });

  for (const command of ['/status', '/init', '!echo SAME_OUTPUT']) {
    test(agent + ': ' + command + ' opens the live popup and types with fixed pauses without screen reads', async t => {
      const h = dictationHarness(t, { './terminal-screen': { useScreen: () => ({ rows: composerRows(agent) }), readScreen: () => assert.fail('typed commands never read the screen') } });
      h.props.terminal.agent = agent;
      for (let repeat = 0; repeat < 2; repeat++) {
        h.edit(command); h.press('Enter'); await h.tick(0);
        assert.equal(h.popup().props.command, command);
        assert.deepEqual(h.written.slice(repeat * 3).map(item => item.text), ['\x15']);
        await h.tick(59); assert.equal(h.written.length, repeat * 3 + 1);
        await h.tick(1); assert.equal(h.written.at(-1).text, command);
        await h.tick(149); assert.equal(h.written.length, repeat * 3 + 2);
        await h.tick(1); assert.equal(h.written.at(-1).text, '\r');
        await h.tick(30000); assert.equal(h.written.length, (repeat + 1) * 3);
        assert.equal(h.popup().props.command, command, 'the CLI returning idle never closes its popup');
        h.popup().props.onClose(); h.render();
        assert.equal(h.popup(), undefined); assert.equal(h.written.length, (repeat + 1) * 3);
      }
      assert.deepEqual(h.pasted, []); assert.deepEqual(h.echoed, []);
    });
  }
}

test('a typed command waits for a transient pending xterm frame without losing its remaining keys', async t => {
  let pending = false;
  const h = dictationHarness(t, { './terminal-screen': { useScreen: () => ({ rows: composerRows('claude'), pending }) } });
  h.props.terminal.agent = 'claude'; h.render();
  window.agentrix.writeTerminal = (id, text) => { h.written.push({ id, text }); if (text === '\x15') { pending = true; h.render(); } };
  h.edit('/status'); h.press('Enter'); await h.tick(0); await h.tick(60);
  assert.deepEqual(h.written.map(item => item.text), ['\x15']);
  pending = false; h.render(); await h.tick(20); await h.tick(150);
  assert.deepEqual(h.written.map(item => item.text), ['\x15', '/status', '\r']);
  assert.deepEqual(h.pasted, []);
});

test('a real dialog cancels a typed command during its pending-frame wait', async t => {
  let pending = false, rows = composerRows('claude');
  const h = dictationHarness(t, { './terminal-screen': { useScreen: () => ({ rows, pending }) } });
  h.props.terminal.agent = 'claude'; h.render();
  window.agentrix.writeTerminal = (id, text) => { h.written.push({ id, text }); if (text === '\x15') { pending = true; h.render(); } };
  h.edit('/status'); h.press('Enter'); await h.tick(0); await h.tick(60);
  rows = ['Settings', 'Esc to close']; pending = false; h.render(); await h.tick(20);
  rows = composerRows('claude'); h.render(); await h.tick(150); await h.tick(2000);
  assert.deepEqual(h.written.map(item => item.text), ['\x15']); assert.deepEqual(h.pasted, []);
});

test('cancellation queued as readiness settles still prevents the next typed-command key', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let active = true, reads = 0; const writes = [];
  const sending = require('../src/features/reading/reading-command.ts').typeReadingCommand('/status', key => writes.push(key), () => active, () => {
    if (++reads === 2) queueMicrotask(() => { active = false; });
    return true;
  });
  t.mock.timers.tick(60); for (let i = 0; i < 6; i++) await Promise.resolve();
  t.mock.timers.tick(150); await sending;
  assert.deepEqual(writes, ['\x15']);
});

test('session A to B to A, terminal selection and unmount cancel every delayed command key', async t => {
  for (const change of ['session', 'terminal', 'selection', 'unmount', 'close']) await t.test(change, async t => {
    const h = dictationHarness(t);
    h.edit('/status'); h.press('Enter'); await h.tick(0);
    assert.deepEqual(h.written.map(item => item.text), ['\x15']);
    if (change === 'session') { h.props.terminal.sessionId = 'B'; h.render(); h.props.terminal.sessionId = 'session'; h.render(); }
    if (change === 'terminal') { h.props.terminal.id = 'B'; h.render(); h.props.terminal.id = 'dictation'; h.render(); }
    if (change === 'selection') { h.props.active = false; h.render(); h.props.active = true; h.render(); }
    if (change === 'unmount') h.unmount();
    if (change === 'close') { h.popup().props.onClose(); h.render(); }
    await h.tick(60); await h.tick(150); await h.tick(30000);
    assert.deepEqual(h.written.map(item => item.text), ['\x15']);
    if (change !== 'unmount') assert.equal(h.popup(), undefined);
  });
});

test('a normal prompt paste resolving after session A to B to A never sends Enter into the returned session', async t => {
  let finishPaste;
  const h = dictationHarness(t);
  window.agentrix.pasteTerminal = () => new Promise(resolve => { finishPaste = resolve; });
  h.edit('normal prompt'); h.press('Enter');
  h.props.terminal.sessionId = 'B'; h.render(); h.props.terminal.sessionId = 'session'; h.render();
  finishPaste({ ok: true }); await h.tick(1000); await h.tick(1000);
  assert.deepEqual(h.written, []);
});

test('an external command uses the popup and leaves the composer draft alone', async t => {
  const h = dictationHarness(t);
  h.edit('keep my draft'); h.command('/usage'); await h.tick(0); await h.tick(60); await h.tick(150);
  assert.equal(h.popup().props.command, '/usage'); assert.equal(h.node.value, 'keep my draft');
  assert.deepEqual(h.written.map(item => item.text), ['\x15', '/usage', '\r']);
  h.popup().props.onClose(); h.render(); h.command('/usage'); await h.tick(0); await h.tick(60); await h.tick(150);
  assert.deepEqual(h.written.map(item => item.text), ['\x15', '/usage', '\r', '\x15', '/usage', '\r']);
  assert.equal(h.node.value, 'keep my draft');
});

test('selecting or expanding the popup terminal keeps its send, and losing selection cancels it', async t => {
  const h = dictationHarness(t);
  h.props.active = false; h.render();
  h.command('/status'); await h.tick(0);
  h.props.active = true; h.props.autoFocus = true; h.render();
  await h.tick(60); await h.tick(150);
  assert.ok(h.popup()); assert.deepEqual(h.written.map(item => item.text), ['\x15', '/status', '\r']);
  h.props.autoFocus = false; h.render(); h.render();
  assert.equal(h.popup(), undefined);
});

test('/clear hides the previous entries only after submission and keeps the terminal popup open', async t => {
  const record = { id: 'before-clear', role: 'user', text: 'old conversation' };
  let shown;
  const h = dictationHarness(t, {
    './useReadingConversation': { conversationKey: () => 'clear-test', useReadingHistory: () => historySnapshot([record]) },
    './useVisibleTail': { blocks: entries => { shown = entries; return []; }, conversationTurns: () => [], useVisibleTail: () => ({ earlier: 0, visible: [] }) },
  });
  h.props.terminal.agent = 'claude'; h.edit('/clear'); h.press('Enter'); await h.tick(0); await h.tick(60);
  assert.deepEqual(shown, [record]);
  await h.tick(150); assert.deepEqual(shown, []); assert.ok(h.popup());
});

test('/resume opens the live terminal like every slash command, here and over SSH: no session card', async t => {
  const h = dictationHarness(t);
  for (const remote of [false, true]) {
    h.props.remote = remote; h.written.length = 0; h.render();
    h.edit('/resume'); h.press('Enter'); await h.tick(0); await h.tick(60); await h.tick(150);
    assert.equal(h.popup().props.command, '/resume');
    assert.deepEqual(h.written.map(item => item.text), ['\x15', '/resume', '\r']);
    assert.equal(elements(h.tree()).some(element => element.props.onSent), false);
    h.popup().props.onClose(); h.render();
  }
});

test('the terminal popup closes explicitly by its button, backdrop or cancellation and never translates a key', () => {
  let closes = 0;
  const hooks = { useRef: value => ({ current: value }), useLayoutEffect() {} };
  const { ReadingTerminalPopup } = loadUI('features/reading/ReadingTerminalPopup.tsx', { react: hooks, './terminal-popup': {} });
  const root = ReadingTerminalPopup({ terminalId: 't', sessionId: 's', command: '/config', onReady() {}, onClose: () => closes++, onError: assert.fail });
  for (const key of ['Escape', 'Enter', 'Tab', 'ArrowDown', 'c']) {
    const event = { key, stopPropagation() {}, preventDefault: () => assert.fail('xterm owns the key') };
    root.props.onKeyDown(event); root.props.onKeyUp(event);
  }
  root.props.onMouseDown({ button: 0, target: {}, currentTarget: {} }); assert.equal(closes, 0);
  const dialog = elements(root).find(element => element.type === 'dialog');
  assert.equal(dialog.props.open, true); let prevented = false;
  dialog.props.onCancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(closes, 1);
  // The backdrop press keeps its default focus change from landing under the closed popup.
  const backdrop = {}; let pressPrevented = false;
  root.props.onMouseDown({ button: 0, target: backdrop, currentTarget: backdrop, preventDefault() { pressPrevented = true; } });
  assert.equal(pressPrevented, true);
  elements(root).find(element => element.type === 'button').props.onClick();
  assert.equal(closes, 3);
});

test('switching to a terminal in another small card leaves this popup and focus alone', t => {
  const saved = globalThis.document, listeners = new Map(), cleanups = [], closes = [];
  globalThis.document = { addEventListener: (name, take) => listeners.set(name, take), removeEventListener: name => listeners.delete(name) };
  t.after(() => { for (const cleanup of cleanups) cleanup?.(); globalThis.document = saved; });
  let restored = 0, ready = 0;
  const hooks = { useRef: value => ({ current: value }), useLayoutEffect: effect => cleanups.push(effect()) };
  const { ReadingTerminalPopup } = loadUI('features/reading/ReadingTerminalPopup.tsx', { react: hooks, './terminal-popup': { mountReadingTerminal: () => () => restored++ } });
  ReadingTerminalPopup({ terminalId: 'A', sessionId: 's', command: '/status', onReady: () => ready++, onClose: focus => closes.push(focus), onError: assert.fail });
  assert.equal(ready, 1);
  const target = id => ({ closest: () => ({ dataset: { terminalId: id } }) });
  listeners.get('pointerdown')({ target: target('A') }); assert.deepEqual(closes, []);
  listeners.get('focusin')({ target: target('B') }); assert.deepEqual(closes, []);
  cleanups.shift()(); assert.equal(restored, 1);
});

test('a generated picture shows its prompt as a two-line summary and a toggle appears only when the summary is cut off', t => {
  const css = readCss('src/features/reading/reading.css');
  const measured = { scrollHeight: 20, clientHeight: 20 };
  const view = conversationView({}, { useRef: initial => ({ current: initial ?? measured }) });
  t.after(() => view.dispose());
  let measure, observed;
  stubGlobals(t, { ResizeObserver: class {
    constructor(callback) { measure = callback; }
    observe(element) { observed = element; }
    disconnect() {}
  } });
  const props = { src: 'fixture.png', picture: { path: 'fixture.png', prompt: 'prompt' }, projectId: 'p', onError: assert.fail };
  const render = () => elements(view.render('GeneratedImage', props).result);
  const fig = render().find(node => node.type === 'figcaption');
  const toggle = () => render().find(node => node.props.className === 'reading-generated-toggle');
  assert.equal(toggle(), undefined);
  assert.equal(fig.props.title, undefined);
  assert.equal(observed, measured);
  measured.scrollHeight = 40;
  measure();
  assert.equal(toggle().props['aria-expanded'], false);
  assert.equal(toggle().props['aria-controls'], fig.props.id);
  toggle().props.onClick();
  assert.equal(toggle().props['aria-expanded'], true);
  assert.equal(render().find(node => node.type === 'figcaption').props.className, 'is-expanded');
  measured.scrollHeight = measured.clientHeight;
  measure();
  assert.equal(toggle().props['aria-expanded'], true);
  toggle().props.onClick();
  assert.equal(toggle(), undefined);
  assertRule(css, '.reading-generated figcaption', { '-webkit-line-clamp': '2', 'font-size': 'calc(var(--fs-meta) * var(--reading-text))', 'line-height': '1.5', color: 'var(--text-3)' });
  assertRule(css, '.reading-generated figcaption.is-expanded', { display: 'block', overflow: 'visible', 'white-space': 'pre-wrap' });
  assert.equal(en['展开提示词'], 'Show prompt'); assert.equal(en['收起'], 'Collapse');
});

const { latestResult, resultActions, elapsed, lastRound } = require('../src/features/reading/result-round.ts');
const roundPicture = (id, minute) => readingEntry(id, 'assistant', minute, { text: 'drawn', images: ['data:image/png;base64,AA'], generated: { path: '/home/.codex/generated_images/t/one.png', prompt: 'a prompt' } });
const roundEdit = (id, minute, written = ['/p/a.ts']) => readingTool(id, minute, { kind: 'edit', tool: 'apply_patch', written });
const idle = { idle: true, interrupted: false };

test('the latest round is detected from the entries: a picture, files, a text answer, a failure, nothing while it works', () => {
  const ask = readingEntry('u', 'user', 1, { text: 'draw it' });
  assert.equal(latestResult([], idle), null);
  assert.equal(latestResult([ask], idle), null, 'a message with no answer yet has no result');
  assert.equal(latestResult([ask, roundPicture('g', 3)], { idle: false, interrupted: false }), null, 'nothing while the agent works or waits');
  const picture = latestResult([ask, readingEntry('a', 'assistant', 2, { text: 'on it' }), roundPicture('g', 3), readingEntry('z', 'assistant', 4, { text: 'both done' })], idle);
  assert.equal(picture.kind, 'picture'); assert.equal(picture.anchor, 'g'); assert.equal(picture.picture.prompt, 'a prompt'); assert.equal(picture.reply, 'both done');
  const code = latestResult([ask, roundEdit('e', 2, ['/p/a.ts', '/p/b.ts']), readingTool('t', 3, { phrase: '运行测试' }), readingTool('x', 3, { phrase: '运行 1 条命令' }), readingEntry('z', 'assistant', 4, { text: 'done' })], idle);
  assert.equal(code.kind, 'code'); assert.equal(code.anchor, 'z'); assert.deepEqual(code.written, ['/p/a.ts', '/p/b.ts']);
  assert.deepEqual(code.checks.map(check => check.id), ['t'], 'only the steps that check work count');
  const text = latestResult([ask, readingTool('r', 2, { kind: 'read' }), readingEntry('z', 'assistant', 4, { text: 'answer' })], idle);
  assert.equal(text.kind, 'text'); assert.equal(text.anchor, 'z');
  assert.equal(latestResult([ask, readingTool('r', 2, { kind: 'read' })], idle), null, 'no reply, picture or file: nothing to hand in');
  const failed = latestResult([ask, roundEdit('e', 2), readingTool('npm test', 3, { failed: true })], idle);
  assert.equal(failed.kind, 'failed'); assert.equal(failed.failure, 'npm test');
  assert.equal(latestResult([ask, readingEntry('z', 'assistant', 4, { text: 'half' })], { idle: true, interrupted: true }).kind, 'failed', 'an interrupted round');
});

test('only your last message starts the round: an answer to a question and a queued message do not', () => {
  const entries = [readingEntry('u1', 'user', 1, { text: 'first' }), readingEntry('a1', 'assistant', 2, { text: 'old reply' }), readingEntry('u2', 'user', 3, { text: 'build it' }),
    readingEntry('q', 'user', 4, { text: 'yes', answer: true }), roundEdit('e', 5), readingEntry('z', 'assistant', 6, { text: 'built' }), readingEntry('w', 'user', 7, { text: 'later', queued: true })];
  const result = latestResult(entries, idle);
  assert.equal(result.request, 'build it'); assert.equal(result.kind, 'code');
  assert.equal(lastRound(entries).goal, 'build it');
});

test('the main conversation leaves out a message main sent the agent on its own and Agentrix’s notice; a split keeps them, and the answer stays', () => {
  const { blocks, conversationTurns, shownBlock } = require('../src/features/reading/useVisibleTail.ts');
  const entries = [readingEntry('u', 'user', 1, { text: 'build it', sender: { kind: 'owner' } }), readingEntry('w', 'user', 2, { text: 'CI done', internal: true }),
    readingEntry('n', 'user', 3, { text: '角色「执行」已结束', sender: { kind: 'system' } }), readingEntry('a', 'assistant', 4, { text: 'seen' })];
  const ids = list => list.map(block => block.entry.id), drawn = turns => turns.map(turn => turn.kind === 'user' ? turn.entry.id : turn.blocks.map(block => block.entry.id));
  assert.deepEqual(drawn(conversationTurns(blocks(entries, true), 0, undefined, true)), ['u', ['a']]);
  assert.deepEqual(ids(blocks(entries, true).filter(shownBlock)), ['u', 'a'], 'a notice is no message the window counts');
  assert.deepEqual(ids(blocks(entries)), ['u', 'w', 'n', 'a'], 'a split keeps every message');
  assert.deepEqual(drawn(conversationTurns(blocks(entries))), ['u', 'w', 'n', ['a']]);
});

test('a message main sent the agent on its own (internal) starts no round: the result still answers the owner’s', () => {
  const entries = [readingEntry('u1', 'user', 1, { text: 'build it' }), roundEdit('e', 2), readingEntry('w', 'user', 3, { text: 'role handed back', internal: true }),
    readingEntry('z', 'assistant', 4, { text: 'built' })];
  assert.equal(latestResult(entries, idle).request, 'build it');
  assert.deepEqual(latestResult(entries, idle).asks.map(ask => ask.id), ['u1']);
  assert.equal(lastRound(entries).goal, 'build it');
});

// The owner's screen: the answer to 发布了吗 (two progress lines and the table) and the answer to a role's notice that came after it in one message,
// with 我：发布了吗 quoted between them. A notice main typed in once the round had ended is a round of its own.
const releaseRound = () => [readingEntry('u', 'user', 27, { text: '发布了吗', sender: { kind: 'owner' } }), readingTool('git log', 27),
  readingEntry('p1', 'assistant', 27, { text: '还没发布：最后一项刚交回' }), readingTool('npm test', 28),
  readingEntry('p2', 'assistant', 30, { text: '检查全过，现在提交并推送。' }), readingTool('git push', 30),
  readingEntry('a1', 'assistant', 31, { text: '还没发布：1.6.10 已提交并推送' })];
const roleNotice = (id, minute) => readingEntry(id, 'user', minute, { text: '[Agentrix] Role run r1 has ended.', sender: { kind: 'system' }, internal: true });

test('a notice main typed in after the round ended begins a round of its own: its answer is its own turn, quoting and resending nothing', () => {
  const { blocks, conversationTurns } = require('../src/features/reading/useVisibleTail.ts');
  const entries = [...releaseRound(), roleNotice('w', 31), readingEntry('a2', 'assistant', 31, { text: '这五条通知说的都是已经处理过的任务' })];
  const result = latestResult(entries, idle);
  assert.equal(result.anchor, 'a2');
  assert.deepEqual(result.asks, [], 'the owner’s question is not quoted over the answer to a notice');
  assert.equal(result.request, '', 'nothing to send again: the notice is not the owner’s words');
  assert.deepEqual(lastRound(entries), { goal: '', reply: '这五条通知说的都是已经处理过的任务', written: [] });
  const turns = conversationTurns(blocks(entries, true), 0, undefined, true);
  assert.deepEqual(turns.map(turn => turn.kind === 'agent' ? turn.blocks.filter(block => block.kind === 'message').map(block => block.entry.id) : turn.kind),
    ['user', ['p1', 'p2', 'a1'], ['a2']], 'the owner’s question, its answer, then the answer to the notice, each its own turn; the notice draws nothing');
  const notices = [roleNotice('w1', 31), roleNotice('w2', 31)];
  assert.deepEqual(conversationTurns(blocks([...releaseRound(), ...notices, readingEntry('a2', 'assistant', 32, { text: 'seen' })], true), 0, undefined, true).length, 3,
    'two notices typed in together begin one round');
});

test('the reading view draws each answer as its own message: the notice’s answer has its own name line and no quote, and the owner’s question heads its round', t => {
  const { state, render } = readingHarness(t, [...releaseRound(), roleNotice('w', 31), readingEntry('a2', 'assistant', 31, { text: '这五条通知说的都是已经处理过的任务' })]);
  state.terminal.agent = 'claude';
  let html = render();
  assert.equal((html.match(/class="reading-step is-agent/g) || []).length, 2, 'two answers, two name lines');
  assert.doesNotMatch(html, /reply-quote/, 'the answer to a notice quotes nobody');
  assert.doesNotMatch(html, /Role run r1/, 'the notice itself is never drawn');
  state.entries = releaseRound();
  html = render();
  const quote = html.indexOf('class="reply-quote"'), progress = html.indexOf('还没发布：最后一项刚交回'), answer = html.indexOf('还没发布：1.6.10');
  assert.ok(html.indexOf('发布了吗') < quote && quote < progress && progress < answer, 'the question, then everything said in answer to it');
  assert.equal((html.match(/reading-assistant is-claude is-progress/g) || []).length, 2, 'the two lines on the way are progress');
  assert.match(html, /class="reading-assistant is-claude"[^>]*>(?:(?!is-progress)[\s\S])*还没发布：1\.6\.10/, 'the answer is drawn in full ink');
  assertRule(readCss('src/features/reading/reading-flow.css'), '.reading-assistant.is-progress', { color: 'var(--flow-muted)' });
});

test('a result carries the messages it answers: one sent mid-turn joins the round, one an answer in words came after does not', () => {
  const pictures = ['data:image/png;base64,AA'], owner = { kind: 'owner' }, system = { kind: 'system' };
  const entries = [readingEntry('u1', 'user', 1, { text: 'first' }), readingEntry('a1', 'assistant', 2, { text: 'old reply' }),
    readingEntry('u2', 'user', 3, { text: '[Image #25] build it', images: pictures, sender: owner }), roundEdit('e', 4),
    readingEntry('q', 'user', 4, { text: 'yes', answer: true }), readingEntry('u3', 'user', 5, { text: 'also this', sender: system }), roundEdit('f', 6),
    readingEntry('z', 'assistant', 7, { text: 'built' }), readingEntry('w', 'user', 8, { text: 'later', queued: true })];
  const { asks } = latestResult(entries, idle);
  assert.deepEqual(asks.map(({ id, inserted }) => [id, inserted]), [['u2', false], ['u3', true]], 'the answer to a question and the queued message are not asked');
  assert.deepEqual(asks[0], { id: 'u2', text: '[Image #25] build it', images: pictures, at: entries[2].at, sender: owner, inserted: false });
  assert.deepEqual(asks[1].sender, system);
  assert.deepEqual(latestResult(entries.slice(0, 2), idle).asks.map(ask => ask.id), ['u1'], 'a round with one message asks one');
  const omitted = latestResult([{ ...entries[2], imagesOmitted: true }, entries[7]], idle).asks[0];
  assert.equal(omitted.imagesOmitted, true, 'pictures the record could not keep are said to be gone');
});

test('the buttons under a result depend on its kind and whether the agent can be sent to; a remote picture can be saved too', () => {
  const ask = readingEntry('u', 'user', 1, { text: 'draw' });
  const ids = (result, options) => resultActions(result, options).map(action => `${action.id}${action.disabled ? '!' : ''}`);
  const picture = latestResult([ask, roundPicture('g', 2)], idle);
  assert.deepEqual(ids(picture, { canSend: true }), ['enlarge', 'save', 'continue']);
  assert.deepEqual(ids(latestResult([ask, roundEdit('e', 2), readingEntry('z', 'assistant', 3, { text: 'ok' })], idle), { canSend: true }), ['open', 'continue']);
  assert.deepEqual(ids(latestResult([ask, readingEntry('z', 'assistant', 3, { text: 'ok' })], idle), { canSend: true }), ['ask', 'copy']);
  const failed = latestResult([ask, readingTool('npm test', 2, { failed: true })], idle);
  assert.deepEqual(ids(failed, { canSend: true }), ['retry', 'continue']);
  assert.deepEqual(ids(failed, { canSend: false }), ['retry!', 'continue'], 'a retry waits for the agent to sit at its input');
});

test('the duration of a round comes from data it already has', () => {
  assert.deepEqual(elapsed(0, 190000), { hours: 0, minutes: 3, seconds: 10 }); assert.deepEqual(elapsed(0, 3900000), { hours: 1, minutes: 5, seconds: 0 });
});

const { ResultStatus, taskName } = loadUI('features/reading/ResultCard.tsx');
const { ResultLead } = loadUI('features/reading/ReplyQuote.tsx', noTeam);
// The status in the name line: its announced label, and its tooltip, which says when the round began and the task's own name when it has one.
function assertResultStatus(result, taskTitle, expected, label = 'Done') {
  const html = renderToStaticMarkup(ResultStatus({ result, taskTitle }));
  assert.equal(taskName(result, taskTitle), expected);
  assert.ok(html.includes(`role="status" aria-label="${label}"`), 'the status announces the translated result label');
  assert.equal(html.match(/title="([^"]*)"/)[1], ['Started 16:01', expected].filter(Boolean).join(' · '), 'the tooltip names the task, never in a line of its own');
  assert.doesNotMatch(html, /<h3|result-title/, 'no heading: the quote says what was asked');
}

test('a round’s status is one line in the name row: done is only its end time, failed and stopped have their own shape and word', () => {
  const ask = readingEntry('u', 'user', 1, { text: 'Finish the task.' });
  for (const entry of [readingEntry('a', 'assistant', 2, { text: 'Done.' }), roundEdit('e', 2), roundPicture('g', 2)]) {
    const result = latestResult([ask, entry], idle);
    assertResultStatus(result, '**Finished** the task. More details.', 'Finished the task.');
    assert.match(renderToStaticMarkup(ResultStatus({ result })), /^<span class="result-status is-done" role="status"[^>]*><time dateTime="[^"]+">16:02<\/time><\/span>$/,
      'a finished round says only when it ended: no mark, no word, no duration, spend or tokens');
  }
  const failed = latestResult([ask, readingTool('npm test', 3, { failed: true })], idle);
  assert.match(renderToStaticMarkup(ResultStatus({ result: failed })), /class="result-status is-failed" role="status" aria-label="Failed"[^>]*>.*16:03 failed/);
  const stopped = renderToStaticMarkup(ResultStatus({ result: { ...failed, failure: '' } }));
  assert.match(stopped, /class="result-status is-failed is-stopped" role="status" aria-label="Interrupted"[^>]*>.*16:03 interrupted/);
  const css = readCss('src/features/reading/result-card.css');
  assertRule(css, '.result-status', { display: 'inline-flex', 'white-space': 'nowrap', 'min-width': '0' });
  assertRule(css, '.result-status.is-stopped .result-state', { color: 'var(--text-3)' }, 'a stopped round is a grey square, told apart from a failure without colour');
  assertRule(css, '.result-status.is-done', { color: 'var(--text-3)', 'font-variant-numeric': 'tabular-nums' }, 'the end time looks like every other message time');
});

test('a round’s facts from its source (a native session) change only the row’s sentence; duration, spend and tokens are never drawn', () => {
  const ask = readingEntry('u', 'user', 1, { text: 'Finish the task.' }), reply = readingEntry('a', 'assistant', 3, { text: 'Done.' });
  const plain = latestResult([ask, reply], idle), status = result => renderToStaticMarkup(ResultStatus({ result, taskTitle: undefined }));
  const row = result => status(result) + renderToStaticMarkup(React.createElement(ResultLead, { result, projectId: 'p' }));
  assert.equal('facts' in plain, false, 'no facts, no field');
  assert.doesNotMatch(row(plain), /result-took|took|result-sub/, 'no duration, and no line of its own');
  const facts = { durationMs: 83000, spend: '约 $0.12', tokens: '输入 52,000 · 输出 300' }, told = latestResult([ask, reply], { ...idle, facts });
  assert.equal(status(told), status(plain), 'the measured duration, spend and tokens leave the finished row as it was');
  assert.doesNotMatch(row(told), /took|\$0\.12|52,000/);
  assert.doesNotMatch(status(latestResult([ask, readingTool('npm test', 3, { failed: true })], { ...idle, facts })), /took|\$0\.12|52,000/, 'nor a failed one');
  const failed = (options) => latestResult([ask, readingTool('npm test', 3, { failed: true })], { ...idle, ...options });
  assert.equal(failed({}).failure, 'npm test'); assert.equal(failed({ interrupted: true, stopped: true }).failure, '', 'a source that says the round was stopped makes it stopped even when its last step failed');
  assert.equal(failed({ interrupted: true }).failure, 'npm test', 'a terminal round keeps its earlier reading');
  const stopped = failed({ interrupted: true, stopped: true, facts: { message: 'Stopped at the turn limit.' } });
  assert.match(row(stopped), /aria-label="Interrupted"/); assert.ok(row(stopped).includes('<p class="result-sub">Stopped at the turn limit.</p>'));
  assert.doesNotMatch(row(failed({ facts: { durationMs: 1000 } })), /result-sub">Stopped/);
  assert.ok(row(failed({})).includes('<p class="result-failure" role="note">npm test failed</p>'), 'the step that failed is told where the answer would be');
  const said = latestResult([ask, readingTool('npm test', 3, { failed: true, output: '\n  3 tests failed in reading-ui\nstack' })], idle);
  assert.ok(row(said).includes('<p class="result-failure" role="note">npm test failed: 3 tests failed in reading-ui</p>'), 'with the first line it printed');
  assert.doesNotMatch(row(failed({ interrupted: true, stopped: true })), /result-failure/, 'a stopped round failed at nothing');
  assert.doesNotMatch(row(latestResult([ask, reply], { ...idle, failure: 'max_turns reached' })), /result-failure/, 'a failure its source told is its own sentence, not a step');
});

test('a slash command never names its round: a real request in the round does, and a round of only the command says it ran', () => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const stamp = minute => new Date(2026, 9, 17, 16, minute).toISOString();
  const log = new ConversationLog();
  // Claude Code's records of a command it ran, then the reply of the turn an unseen scheduled check started.
  for (const [content, extra] of [
    ['<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>', { isMeta: true }],
    ['<command-name>/effort</command-name>\n            <command-message>effort</command-message>\n            <command-args>high</command-args>', {}],
    ['<local-command-stdout>Set effort level to high (this session only)</local-command-stdout>', {}],
    ['Synthetic scheduled self-check.', { isMeta: true, promptSource: 'system', turnOrigin: 'scheduled' }],
  ]) claudeConversation(log, { type: 'user', uuid: `u${log.list.length}-${content.length}`, timestamp: stamp(1), message: { content }, ...extra });
  claudeConversation(log, { type: 'assistant', uuid: 'reply', timestamp: stamp(15), message: { content: [{ type: 'text', text: 'Checked.' }] } });
  const ran = latestResult(log.list, idle);
  assert.equal(ran.request, '/effort');
  assert.equal(taskName(ran, '/effort high'), '', 'the command is the request the quote shows, so it is no name of its own');
  assert.equal(taskName(ran, undefined), '');
  assert.equal(taskName(ran, 'Fix the parser'), 'Fix the parser');
  // The command was Agentrix's own routing switch, kept out of the round: the request is the owner's, so the command is no name.
  const asked = latestResult([readingEntry('u', 'user', 1, { text: 'Explain the parser.' }), readingEntry('a', 'assistant', 2, { text: 'It reads tokens.' })], idle);
  assertResultStatus(asked, '/effort high', '');
});

test('failed and interrupted statuses retain their labels and tooltips', () => {
  const result = latestResult([readingEntry('u', 'user', 1, { text: 'Run checks.' }), readingTool('npm test', 2, { failed: true })], idle);
  for (const [failure, label] of [['npm test', 'Failed'], ['', 'Interrupted']]) {
    assertResultStatus({ ...result, failure }, 'Run the checks', 'Run the checks', label);
  }
});

test('a reply stored as the task title contributes only its opening sentence to the result heading and native tooltip', t => {
  const { PromptQueue } = require('../electron/prompt-queue.cjs');
  const request = 'Explain why the updater download failed.';
  const reply = [
    'The update check worked but the download failed. Your copy is **0.8.0**, which still has the old u…',
    '',
    '**How the update works:**',
    '1. **Check:** Ask `api.github.com` for the latest release.',
    '2. **Download:** Fetch the installer from `github.com` and `objects.githubusercontent.com`.',
    '3. **Install:** Restart after the download finishes.',
    '',
    '| Host | Without proxy | With proxy |',
    '|---|---|---|',
    '| `api.github.com` | **Works** | Works |',
    '| `github.com` | Fails | Works |',
    '| `objects.githubusercontent.com` | Fails | Works |',
    '',
    '【交付】',
    '问题：The update check succeeded but the installer download failed.',
    '原因：The release API and the installer use different hosts.',
    '结果：The proxy must cover all download hosts.',
  ].join('\n');
  const queue = new PromptQueue();
  queue.start(request, 1000); queue.reply({ at: 1500, text: reply }); queue.finish(2000);
  assert.equal(queue.task.title, reply, 'the queue hands the whole delivery reply to terminal.taskTitle');
  const entries = [readingEntry('u', 'user', 1, { text: request }), readingEntry('a', 'assistant', 2, { text: reply })];
  const result = latestResult(entries, idle), expected = 'The update check worked but the download failed.';
  assert.equal(result.reply, reply, 'the reply itself remains complete');
  assertResultStatus(result, queue.task.title, expected);
  const { state, render } = readingHarness(t, entries);
  state.terminal.taskTitle = queue.task.title;
  const html = render(), tip = html.match(/class="result-status is-done" role="status" aria-label="Done" title="([^"]*)"/)[1];
  assert.equal(tip, `Started 16:01 · ${expected}`);
  assert.doesNotMatch(tip, /Your copy|How the update works|api\.github\.com|\*\*|\| Host|\|---/);
  assert.ok(html.includes('Your copy is **0.8.0**'), 'the reply body is still shown below the quote');
});

test('result titles remove inline Markdown and block markers before selecting the first sentence or line', () => {
  const result = latestResult([readingEntry('u', 'user', 1, { text: 'Explain the outcome.' }), readingEntry('a', 'assistant', 2, { text: 'Complete reply.' })], idle);
  for (const [source, expected] of [
    ['**Fixed** the *updater* with _retries_ and __checks__. More details.', 'Fixed the updater with retries and checks.'],
    ['## [**Read** the _release notes_](https://example.com/release). Body follows.', 'Read the release notes.'],
    ['1. **Retry** `github.com` with [the proxy](https://example.com/proxy). Next step.', 'Retry github.com with the proxy.'],
    ['- *Download* from ``objects.githubusercontent.com``', 'Download from objects.githubusercontent.com'],
    ['+ **Install** the update\nThe following line is the body.', 'Install the update'],
    ['> ### **How the update works:**\n1. **Check** the host.', 'How the update works:'],
    ['\n\t **Update**   `0.8.0`\t from `host_name`\r\nBody on the next line.', 'Update 0.8.0 from host_name'],
    ['**部署完成**。后面是详细说明。', '部署完成。'],
    ['**Ready**? More details.', 'Ready?'],
    ['**Done**! More details.', 'Done!'],
  ]) assertResultStatus(result, source, expected);
});

test('a long result title stays complete in the visible text and native tooltip', () => {
  const expected = `Updated ${Array.from({ length: 60 }, (_, index) => `component ${index}`).join(', ')} successfully.`;
  const result = latestResult([readingEntry('u', 'user', 1, { text: 'Update the components.' }), readingEntry('a', 'assistant', 2, { text: 'Done.' })], idle);
  assert.ok(expected.length > 600);
  assertResultStatus(result, `**${expected}** The rest of the reply stays out of the title.\n| Host | Without proxy |`, expected);
});

test('missing, empty Markdown and copied request titles give the round no name of its own', () => {
  const { PromptQueue } = require('../electron/prompt-queue.cjs');
  const request = 'Fix the updater. Then check the download.', reply = '**Done.** This reply has no delivery block.';
  const queue = new PromptQueue();
  queue.start(request, 1000); queue.reply({ at: 1500, text: reply }); queue.finish(2000);
  assert.equal(queue.task.title, request, 'without a delivery summary, the upstream title is still the user message');
  const result = latestResult([readingEntry('u', 'user', 1, { text: request }), readingEntry('a', 'assistant', 2, { text: reply })], idle);
  for (const kind of ['picture', 'code', 'text', 'failed']) for (const source of [undefined, '', ' \r\n ', '***', queue.task.title, '# **FIX THE UPDATER.**\nOther details.']) {
    assertResultStatus({ ...result, kind }, source, '', kind === 'failed' ? 'Interrupted' : 'Done');
  }
  assertResultStatus({ ...result, kind: 'failed', failure: 'download failed' }, undefined, '', 'Failed');
});

test('the latest round alone carries the quote, its status in the name line and the actions, and the composer invites the next step', t => {
  const entries = [readingEntry('u1', 'user', 1, { text: 'first' }), roundPicture('g1', 2), readingEntry('u2', 'user', 5, { text: 'build it' }), roundEdit('e', 6), readingEntry('z', 'assistant', 7, { text: 'built it' })];
  const { state, render } = readingHarness(t, entries);
  state.terminal.taskTitle = 'Built the app';
  let html = render();
  assert.equal((html.match(/class="result-status/g) || []).length, 1, 'one status, for the latest round only');
  assert.equal((html.match(/class="reply-quote[ "]/g) || []).length, 1, 'one quote, for the latest round only');
  assert.match(html, /<div class="reading-step-head"><b class="reading-step-label">Codex<\/b><span class="result-status is-done" role="status" aria-label="Done" title="Started 16:05 · Built the app">/,
    'the status takes the place of the time in the name line, and the task’s own name is its tooltip');
  assert.match(html, /placeholder="Keep editing, or describe the next step…"/);
  assert.equal((html.match(/class="result-actions"/g) || []).length, 1);
  assert.match(html, /<div class="reading-turn-item-body"><div class="reply-quote"/, 'the result entry has no time stamp of its own: the name line says when it ended');
  assert.match(html, /<b class="reply-quote-who">Me: <\/b>build it/);
  assert.match(html, /aria-label="Open file"[^>]*>[\s\S]*aria-label="Keep editing"[\s\S]*class="result-more"/, 'the ··· menu ends the row of buttons');
  assert.equal((html.match(/is-latest/g) || []).length, 2, 'the last user step and the last agent step are the latest');
  const quote = html.indexOf('class="reply-quote"');
  assert.ok(quote < html.indexOf('built it') && html.indexOf('built it') < html.indexOf('result-actions'), 'the quote, then the reply, then the actions, never repeated');
  assert.ok(html.indexOf('build it') < html.indexOf('reading-step is-agent is-codex is-latest'), 'the owner’s own bubble stays where it was');
  state.terminal.codexActivity = 'working';
  html = render();
  assert.doesNotMatch(html, /reply-quote|result-actions|role="status" aria-label="Done"/, 'no quote or result while the agent works');
  assert.doesNotMatch(html, /placeholder="Keep editing/);
  state.terminal.codexActivity = 'idle'; state.pending = [{ id: 'p', text: 'next', at: 99, sending: false }];
  assert.doesNotMatch(render(), /result-status|reply-quote/, 'nor once the next message is sent');
});

test('the quote is "<who>: <words>" with no heading line, shows a message’s pictures where its [Image #N] words stood, and goes back to it', () => {
  const { ReplyQuote } = loadUI('features/reading/ReplyQuote.tsx', noTeam);
  const { omitted } = require('../electron/picture-values.json');
  const ask = (id, text, extra = {}) => ({ id, text, at: new Date(2026, 9, 17, 23, 57).getTime(), inserted: false, ...extra });
  const quote = asks => renderToStaticMarkup(React.createElement(ReplyQuote, { asks, projectId: 'p' }));
  const one = quote([ask('u', '[Image #25]这种好像是没有正确渲染', { images: ['data:image/png;base64,AA'] })]);
  assert.match(one, /^<div class="reply-quote"><div class="reply-quote-items">/, 'a quote of the owner, never a heading');
  assert.doesNotMatch(one, /reply-quote-head|Reply to/, 'no 回复 XX · time line');
  assert.match(one, /<button type="button" class="reply-quote-thumb" title="Click to enlarge" aria-label="Enlarge Attached image 1"><img src="data:image\/png;base64,AA"/);
  assert.match(one, /<button type="button" class="reply-quote-text" title="Go to the original message"><span><b class="reply-quote-who">Me: <\/b>这种好像是没有正确渲染<\/span><\/button>/);
  assert.doesNotMatch(one, /\[Image #25\]/, 'the placeholder is the picture now');
  const pictures = quote([ask('u', '[Image #29]', { images: ['data:image/png;base64,AA'] })]);
  assert.match(pictures, /<b class="reply-quote-who">Me: <\/b><span class="is-quiet">1 pictures<\/span>/, 'only pictures: their count, never an empty line');
  const many = quote([ask('u', '[Image #26][Image #27][Image #28][Image #29] 间距', { images: ['a', 'b', omitted] })]);
  assert.match(many, /class="reply-quote-row is-many"/);
  assert.equal((many.match(/class="reply-quote-thumb"/g) || []).length, 2, 'the pictures that can be shown are buttons');
  assert.match(many, /class="reply-quote-thumb is-gone" role="img" title="This image is too large to display here"/);
  assert.match(many, /class="reply-quote-thumb is-gone" role="img" title="Picture not kept"/, 'a placeholder with no picture recorded has a cell of its own');
  assert.doesNotMatch(many, /is-more/, 'four cells fit');
  const six = quote([ask('u', `${[1, 2, 3, 4, 5, 6].map(n => `[Image #${n}]`).join('')} six`, { images: ['a', 'b', 'c', 'd', 'e', 'f'] })]);
  assert.equal((six.match(/class="reply-quote-thumb"/g) || []).length, 3);
  assert.match(six, /<span class="reply-quote-thumb is-more">\+3<\/span>/, 'four cells at most, the last counting the rest');
  const notice = quote([ask('n', '角色「执行」已结束', { sender: { kind: 'system' } })]);
  assert.match(notice, /^<div class="reply-quote is-system">/); assert.match(notice, /<b class="reply-quote-who">Agentrix notice: <\/b>角色「执行」已结束/); assert.doesNotMatch(notice, /Me:|You/);
  const two = quote([ask('a', 'make it a menu', { sender: { kind: 'owner' } }), ask('b', 'shorter text too', { inserted: true })]);
  assert.equal((two.match(/<b class="reply-quote-who">Me: <\/b>/g) || []).length, 2, 'each message of a merged quote says whose it is');
  assert.match(two, /<div class="reply-quote-item is-multi" data-ask="b"><span class="reply-quote-meta">23:57<em>Added mid-turn<\/em><\/span>/);
  const mixed = quote([ask('o', 'which colour?'), ask('p', 'check this change', { sender: { kind: 'planner' } })]);
  assert.match(mixed, /^<div class="reply-quote is-system">/, 'a quote with a message that was not the owner’s keeps its own look');
  assert.match(mixed, /Me: <\/b>which colour\?[\s\S]*Main model: <\/b>check this change/);
  assert.equal(quote([ask('e', '  ')]), '', 'nothing to quote, no quote');
  const css = readCss('src/features/reading/reading-quote.css');
  assertRule(css, '.reply-quote', { background: 'var(--soft)', 'border-radius': 'var(--radius-control)', 'font-size': 'calc(var(--fs-ui) * var(--reading-text))', color: 'var(--text-2)' },
    'a soft well hugging the quieter words');
  assertRule(css, '.reply-quote.is-system', { outline: '1px dashed var(--border)' });
  assertRule(css, '.reply-quote-thumb', { width: '48px', height: '48px', 'border-radius': 'var(--radius-control)' });
  assertRule(css, '.reply-quote-text > span', { '-webkit-line-clamp': '2' });
  for (const words of ['我', '：', '中途补充', '{count} 张图片', 'Agentrix 通知', '跳到原消息', '图片未保留', '开始 {time}', '开始 · 进行中']) {
    assert.ok(words in en, `${words} has an English translation`);
  }
});

test('the owner’s bubble drops the [Image #N] words of a picture shown under it and keeps those of one that is not', () => {
  const { UserMessage } = loadUI('features/reading/PendingPromptEntries.tsx', { './Markdown': { Markdown: ({ text }) => text } });
  const { unavailable } = require('../electron/picture-values.json');
  const bubble = (text, images) => renderToStaticMarkup(React.createElement(UserMessage, { text, images }));
  assert.match(bubble('[Image #25]这种好像是没有正确渲染', ['data:image/png;base64,AA']), /<p class="is-folded">这种好像是没有正确渲染<\/p>/);
  assert.match(bubble('[Image #25] look', [unavailable]), /<p class="is-folded">\[Image #25\] look<\/p>/, 'a picture that cannot be shown keeps its words');
  assert.match(bubble('[Image #25] look', []), /\[Image #25\] look/, 'no picture recorded: the words say there was one');
});

test('a picture result shows the picture first, then its sentence and its prompt, and the earlier pictures keep their order', t => {
  const { state, render } = readingHarness(t, [readingEntry('u1', 'user', 1, { text: 'one' }), roundPicture('g1', 2), readingEntry('u2', 'user', 5, { text: 'two' }), roundPicture('g2', 6)]);
  const html = render(), [earlier, latest] = html.split(/(?=<div class="reading-step is-agent)/).slice(1);
  assert.ok(earlier.indexOf('drawn') < earlier.indexOf('<figure'), 'an earlier round keeps its words before the picture');
  assert.match(latest, /reading-generated is-result/);
  assert.ok(latest.indexOf('<img') < latest.indexOf('drawn') && latest.indexOf('drawn') < latest.indexOf('<figcaption'), 'picture, sentence, prompt');
  assert.ok(latest.indexOf('<figcaption') < latest.indexOf('result-actions'));
  state.terminal.codexActivity = 'interrupted';
  assert.match(render(), /Interrupted/);
});

test('the reading view keeps two vertical lines: the avatars and the reply text edge, which the composer and every row share', () => {
  const flow = readCss('src/features/reading/reading-flow.css');
  const css = readCss('src/features/reading/reading.css');
  const card = readCss('src/features/reading/result-card.css');
  const narrow = css.rule('.reading-view', '@container (max-width: 480px)');
  assert.partialDeepStrictEqual(narrow, { '--reading-inset': '0px', '--turn-pad': '0px' }, 'in a card narrower than 480px the content edge is the avatars edge');
  assertRule(flow, '.reading-step-body > .reading-turn', { 'margin-left': 'calc(var(--reading-inset) - var(--step-lead) - var(--turn-pad))' });
  assertRule(flow, '.reading-assistant', { padding: '0 16px 0 var(--turn-pad)' });
  assertRule(flow, '.reading-turn-tools', { position: 'relative', 'min-width': '0', 'padding-left': 'var(--turn-pad)' }, 'the pill starts on the content edge');
  assert.deepEqual(flow.blocks.filter(({ selectors }) => selectors.some(selector => /\.reading-turn-tools.*::before|\.reading-turn-mark|\.reading-tool-icon/.test(selector))), [],
    'a tool group has no icon or rail, and its opened rows no kind icon: the pill and the state marks alone');
  assertRule(flow, '.reading-turn > .reading-status', { 'margin-left': 'var(--turn-pad)' });
  assertRule(flow, '.reading-step-body > .reading-status', { 'margin-left': 'calc(var(--reading-inset) - var(--step-lead))' });
  assertRule(css, '.reading-composer', { margin: '4px var(--reading-edge-right) 16px var(--reading-edge-left)' });
  assertRule(css, '.reading-attachments', { display: 'flex', 'align-items': 'center', gap: '8px', margin: '0 var(--reading-edge-right) 8px var(--reading-edge-left)' });
  assertRule(css, '.reading-view', { '--reading-edge-left': 'calc(var(--reading-pad-left) + var(--reading-gutter) + var(--reading-inset))',
    '--reading-edge-right': 'calc(var(--reading-pad-right) + var(--reading-gutter))' }, 'the composer ends on the column\'s right edge, where your messages and the report cards end');
  assertRule(card, '.result-sub, .result-evidence, .result-actions', { 'box-sizing': 'border-box', 'padding-left': 'var(--turn-pad)' });
  assert.equal(card.rule('.result-sub, .result-evidence, .result-actions')['padding-right'], undefined, 'the result rows end on the column\'s right edge too');
  assertRule(card, '.result-failure', { margin: '0 0 0 var(--turn-pad)' });
  assertRule(css, '.reading-content', { gap: '16px' }, 'rounds are told apart by space');
  assertRule(css, '.reading-step.is-user:not(:first-child)', { 'margin-top': '16px' });
});

test('the save-as channel is registered in the main process, the preload and the types', async () => {
  const handlers = new Map(), calls = [], writes = [];
  const saveDialog = { canceled: false, filePath: 'chosen' }, window = {};
  const { saveDialogOptions, saveTarget } = require('../electron/image-save.cjs');
  registerImageSave({ findProject: id => ({ kind: id === 'ssh' ? 'ssh' : 'local' }), isGeneratedImage: file => file === 'fixture.png',
    fs: { statSync: () => ({ isFile: () => true }), promises: {
      writeFile: async (...args) => writes.push(['write', ...args]), copyFile: async (...args) => writes.push(['copy', ...args]),
    } }, window, dialog: { showSaveDialog: async (parent, options) => {
      assert.equal(parent, window); assert.equal(options.defaultPath, path.join('pictures', 'fixture.png')); return saveDialog;
    } }, app: { getPath: () => 'pictures' }, saveDialogOptions, saveTarget, t: text => text },
    (name, handler) => handlers.set(name, handler), async (...args) => { calls.push(args); return Buffer.from('remote image'); });
  const save = handlers.get('agent:saveImageAs');
  await assert.rejects(save('other.png', 'ssh'), /只能保存/);
  assert.equal(await save('fixture.png', 'local'), 'chosen.png');
  assert.equal(await save('fixture.png', 'ssh'), 'chosen.png');
  saveDialog.canceled = true;
  assert.equal(await save('fixture.png', 'local'), null);
  assert.deepEqual(writes, [['copy', 'fixture.png', 'chosen.png'], ['write', 'chosen.png', Buffer.from('remote image')]]);
  assert.deepEqual(calls.splice(0), [['ssh', 'fixture.png']]);
  let bridge;
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, api) => { bridge = api; } },
    ipcRenderer: { invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true, value: null }); } } });
  bridge.saveImageAs('fixture.png', 'project');
  assert.deepEqual(calls, [['agent:saveImageAs', 'fixture.png', 'project']]);
  const [method] = sourceNodes('src/shared/types.ts', node => ts.isMethodSignature(node) && node.name.text === 'saveImageAs');
  assert.deepEqual(method.parameters.map(parameter => [parameter.name.text, !!parameter.questionToken, parameter.type.kind]),
    [['file', false, ts.SyntaxKind.StringKeyword], ['projectId', true, ts.SyntaxKind.StringKeyword]]);
  assert.equal(method.type.typeName.text, 'Promise');
  const [result] = method.type.typeArguments;
  assert.equal(result.typeName.text, 'Result');
  assert.deepEqual(result.typeArguments[0].types.map(type => type.literal?.kind ?? type.kind), [ts.SyntaxKind.StringKeyword, ts.SyntaxKind.NullKeyword]);
  for (const text of ['保存图片', '继续修改', '继续追问', '重试', '查看大图', '{time} 失败', '继续修改，或描述下一步…']) assert.ok(text in en, `${text} has an English translation`);
});

test('list markers take the running agent\'s colour: Claude orange for Claude Code, the usage teal for Codex and anything else', t => {
  const { state, render } = readingHarness(t, [readingEntry('a1', 'assistant', 1, { text: '- one' })]);
  for (const [agent, expected] of [['claude', 'claude'], ['codex', 'codex'], ['future-agent', 'codex']]) {
    state.terminal.agent = agent;
    assert.match(render(), new RegExp(`<div class="reading-view" data-agent="${expected}"`), `${agent} marks the reading root`);
  }
  const css = readCss('src/features/reading/reading.css');
  const themes = readCss('src/shared/styles/themes.css');
  assertRule(css, ':is(.reading-view, .conversation-feed)[data-agent="claude"]', { '--list-marker': 'var(--agent-claude)', '--list-number': 'var(--agent-claude-text)' });
  assert.deepEqual(css.blocks.filter(({ selector }) => selector.includes('data-agent="codex"')), [], 'Codex keeps the default');
  const bullet = '.reading-markdown ul > li::before', nested = '.reading-markdown ul ul > li::before', numeralMarker = '.reading-markdown ol > li::marker';
  assertRule(css, bullet, { background: 'var(--list-marker, var(--usage))' });
  assertRule(css, nested, { 'box-shadow': 'inset 0 0 0 1.5px var(--list-marker, var(--usage))' });
  assertRule(css, numeralMarker, { color: 'var(--list-number, var(--usage))' });
  const markerRules = new Set([bullet, nested, numeralMarker]);
  const bareUsage = css.declarations.filter(({ selector, value }) => markerRules.has(selector) && /(?<!, )var\(--usage\)(?!\))/.test(value));
  assert.deepEqual(bareUsage, [], 'no marker rule names the teal without the fallback');
  // The numeral is text: its token reaches 4.5:1 on every light reading surface; dark keeps the brand orange.
  const light = themes.rule(':root[data-theme="light"]'), dark = themes.rule(':root');
  const channel = value => { const c = parseInt(value, 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const lum = hex => 0.2126 * channel(hex.slice(1, 3)) + 0.7152 * channel(hex.slice(3, 5)) + 0.0722 * channel(hex.slice(5, 7));
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const numeral = light['--agent-claude-text'];
  for (const surface of [light['--bg-card'], light['--bg-app'], light['--bg-hover']]) assert.ok(ratio(numeral, surface) >= 4.5, `${numeral} on ${surface}`);
  assert.equal(dark['--agent-claude-text'], 'var(--agent-claude)');
  assert.equal(dark['--agent-claude'], '#d97757');
});

test('a split keeps every step and what it printed; the main conversation keeps of them only the card of a "!" line the owner ran', t => {
  readingHarness(t);
  const common = { './action-text': { stepVerb: step => step.kind }, './Markdown': { Markdown: ({ text }) => React.createElement('p', null, text) }, './FileCards': { FileCards: () => null, previewable: () => false } };
  const { ConversationFeed, ConversationDecorations } = loadUI('features/reading/ConversationFeed.tsx', common);
  const entries = [readingTool('ran-ok', 2, { output: 'LONG_OUTPUT_OK', done: false }), readingTool('ran-bad', 3, { output: '\nboom: first line\nsecond line', failed: true, detail: '退出码 1' }),
    readingTool('shell:s1', 4, { output: 'BANG_OUTPUT', done: false }), readingTool('f1', 5, { kind: 'edit', output: '+DIFF_LINE' }),
    readingTool('native:plan', 6, { kind: 'other', output: 'PLAN_WORDS' })];
  const feed = React.createElement(ConversationFeed, { entries, agent: 'claude', projectId: 'fixture', live: true, onError: assert.fail });
  const split = renderToStaticMarkup(feed);
  for (const word of ['LONG_OUTPUT_OK', 'boom: first line', 'second line', 'BANG_OUTPUT', 'DIFF_LINE', 'PLAN_WORDS']) assert.match(split, new RegExp(word), `the split keeps ${word}`);
  assert.doesNotMatch(split, /reading-tool-reason/);
  const reader = { start: 0, status: null, running: true, beforeResult: null, afterResult: null };
  const main = renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: reader }, feed));
  for (const word of ['ran-ok', 'ran-bad', 'LONG_OUTPUT_OK', 'boom', 'DIFF_LINE', 'PLAN_WORDS']) assert.doesNotMatch(main, new RegExp(word), `the conversation has no ${word}`);
  assert.equal((main.match(/class="reading-tools[ "]/g) || []).length, 1, 'one card: the owner’s own command');
  assert.match(main, /<code title="shell:s1">/); assert.match(main, /BANG_OUTPUT/, 'what the owner’s command printed is its answer');
});

test('ConversationFeed works without a terminal or composer and forwards project links', t => {
  readingHarness(t);
  const entries = [readingEntry('feed-user', 'user', 1, { text: 'Inspect the fixture' }), readingTool('feed-tool', 2, { done: true }), readingEntry('feed-reply', 'assistant', 3, { text: 'Done' })];
  const common = { './action-text': { stepVerb: step => step.kind }, './Markdown': { Markdown: ({ text }) => React.createElement('p', null, text) }, './FileCards': { FileCards: () => null, previewable: () => false } };
  const { ConversationFeed } = loadUI('features/reading/ConversationFeed.tsx', common);
  const html = renderToStaticMarkup(React.createElement(ConversationFeed, { entries, agent: 'codex', projectId: 'fixture', live: false, onError: assert.fail }));
  assert.match(html, /conversation-feed/); assert.equal((html.match(/class="reading-step is-/g) || []).length, 2);
  assert.match(html, /Inspect the fixture/); assert.match(html, /reading-tools/); assert.doesNotMatch(html, /textarea|reading-composer|reading-choice-option/);
  const links = [], hooks = { useMemo: make => make(), useRef: value => ({ current: value }), useContext: () => null, useLayoutEffect() {} };
  const component = loadUI('features/reading/ConversationFeed.tsx', { ...common, ...noTeam, react: hooks }).ConversationFeed;
  const root = component({ entries: [], agent: 'codex', projectId: 'fixture', live: false, onError: assert.fail, onOpenLink: target => links.push(target) });
  let prevented = false;
  root.props.onClick({ target: { closest: selector => selector === '.reading-markdown a' ? { getAttribute: () => 'https://example.invalid/fixture' } : null }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.deepEqual(links, ['https://example.invalid/fixture']);
});

test('an automatic stalled resend with a missing native input never opens or focuses a terminal', async t => {
  let now = 10000; t.mock.method(Date, 'now', () => now);
  const h = dictationHarness(t, {
    './terminal-screen': { useScreen: () => ({ rows: composerRows('codex') }), readScreen: () => null },
    './usePendingPrompts': { usePendingPrompts: () => ({ pending: [{ id: 'stalled', text: 'old send', at: 1, sending: false }], echo() {}, cancelEcho() {} }) },
  });
  h.edit('keep writing'); now += 6000; await h.tick(6000);
  assert.equal(h.popup(), undefined); assert.deepEqual(h.terminalFocused, []); assert.equal(h.node.value, 'keep writing');
  assert.deepEqual(h.written, []); assert.deepEqual(h.pasted, []);
});

test('a popup also preserves focus in another project composer after its typing grace expired', t => {
  const h = popupHarness(t), editable = { matches: selector => selector.split(/,\s*/).includes('textarea') };
  document.body.contains = target => target === editable; document.activeElement = editable;
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.tick(3000);
  assert.ok(h.popup()); assert.equal(h.popup().props.focus, false); assert.equal(document.activeElement, editable);
  assert.deepEqual(h.writes, []);
});

// Message quotes (round r7 F). A quote is a bounded "> " block the next ordinary message carries.
function quoteHarness(t, overrides = {}) {
  const records = [{ id: 'u1', role: 'user', text: 'earlier', at: 1000 }];
  const h = dictationHarness(t, {
    './useReadingConversation': { conversationKey: (id, session) => session, useReadingHistory: () => historySnapshot(records) },
    ...overrides,
  });
  // The reader hands every message the same 引用 action through the feed's decorations.
  const pick = (who, text) => { elements(h.tree()).find(element => element.props.value?.quote).props.value.quote.pick(who, text); h.render(); };
  const chip = () => elements(h.tree()).find(element => element.type?.name === 'QuoteChip');
  return { h, pick, chip };
}

test('a quote goes before the words of the next ordinary message once, and the pending echo carries it', async t => {
  const { h, pick, chip } = quoteHarness(t);
  pick('Codex', 'the plan:\n\nstep one\nstep two');
  assert.deepEqual(chip().props.quote, { who: 'Codex', excerpt: 'the plan:\n\nstep one\nstep two' });
  h.edit('please fix'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(h.pasted.map(item => item.text), ['> **Codex**：\n> the plan:\n>\n> step one\n> step two\n\nplease fix']);
  assert.equal(h.echoed[0].text, h.pasted[0].text);
  assert.equal(chip(), undefined);
});

test('one quote at a time: the newest wins and the chip removes it', t => {
  const { h, pick, chip } = quoteHarness(t);
  pick('你', 'first'); pick('Codex', 'second');
  assert.equal(chip().props.quote.excerpt, 'second');
  chip().props.onRemove(); h.render();
  assert.equal(chip(), undefined);
});

test('a command is typed as it is and keeps the quote for the next message', async t => {
  const { h, pick, chip } = quoteHarness(t);
  pick('Codex', 'keep me');
  h.edit('/status'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(h.written.map(item => item.text), ['\x15']);
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.echoed, []);
  assert.equal(chip().props.quote.excerpt, 'keep me');
});

test('a quote without words of its own is not sent', async t => {
  const { h, pick, chip } = quoteHarness(t);
  pick('Codex', 'alone');
  h.press('Enter'); await h.tick(0);
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.echoed, []);
  assert.equal(chip().props.quote.excerpt, 'alone');
});

test('a message sent again carries its own quote and takes no second one', async t => {
  const prompts = require('../src/features/reading/pending-prompts.ts');
  let clock = 30000;
  t.mock.method(Date, 'now', () => clock);
  const records = [{ id: 'unrelated', role: 'user', text: 'DIFFERENT_MESSAGE', at: 2000 }];
  let state = prompts.addPendingPrompt(prompts.createPendingPrompts('session'), 'lost', 'NEVER_DELIVERED', 1000);
  state = prompts.reconcilePendingPrompts(state, 'session', records, clock);
  const { h, pick, chip } = quoteHarness(t, {
    './useReadingConversation': { conversationKey: (id, session) => session, useReadingHistory: () => historySnapshot(records) },
    './usePendingPrompts': { usePendingPrompts: () => {
      state = prompts.reconcilePendingPrompts(state, 'session', records, clock);
      return { pending: state.prompts, echo(text, images) { state = prompts.addPendingPrompt(state, 'again', text, clock, images); return 'again'; },
        cancelEcho(id) { state = prompts.removePendingPrompt(state, id); } };
    } },
  });
  pick('Codex', 'for the next message');
  h.props.terminal.codexActivity = 'idle';
  clock += 6000; await h.tick(6000);
  assert.deepEqual(h.pasted.map(item => item.text), ['NEVER_DELIVERED']);
  assert.equal(chip().props.quote.excerpt, 'for the next message');
});

test('the quote is dropped when the terminal or session changes', t => {
  const { h, pick, chip } = quoteHarness(t);
  pick('Codex', 'old session');
  h.props.terminal.sessionId = 'other'; h.render(); h.render();
  assert.equal(chip(), undefined);
});

for (const newer of [false, true]) test(`a failed paste returns the quote with the draft${newer ? ' unless a newer quote was picked' : ''}`, async t => {
  const { h, pick, chip } = quoteHarness(t), errors = [];
  let fail;
  h.props.onError = error => errors.push(error);
  window.agentrix.pasteTerminal = () => new Promise(resolve => { fail = resolve; });
  pick('Codex', 'first');
  h.edit('words'); h.press('Enter');
  assert.equal(chip(), undefined);
  if (newer) pick('Codex', 'newer');
  fail({ ok: false, error: 'no paste' }); await h.tick(0);
  assert.deepEqual(errors, ['no paste']);
  assert.equal(chip().props.quote.excerpt, newer ? 'newer' : 'first');
});

test('only a message with words of its own opens the 引用 / 复制 menu, no message carries a quote button, and the standalone feed offers none', t => {
  const { state, render, environment } = readingHarness(t, [
    readingEntry('u1', 'user', 10, { text: 'first prompt' }), readingTool('cmd', 11),
    readingEntry('a1', 'assistant', 12, { text: 'a reply' }), readingEntry('a2', 'assistant', 13, { text: 'too big', omitted: true }),
    readingEntry('a3', 'assistant', 14, { images: ['picture'] }),
  ]);
  const html = render();
  assert.equal((html.match(/<div[^>]*data-reading-entry[^>]*aria-haspopup="menu"/g) || []).length, 2, 'the owner message and the reply with words');
  assert.equal((html.match(/<div[^>]*data-reading-entry="(?:u1|a1)"[^>]*tabindex="0"/g) || []).length, 2, 'focusable, so the menu key opens it');
  assert.doesNotMatch(html, /reading-quote-action|aria-label="Quote this message"/, 'no quote button on any message');
  assert.doesNotMatch(html, /role="menu"/, 'the menu is closed until the right click');
  const { ConversationFeed } = loadUI('features/reading/ConversationFeed.tsx', environment);
  const standalone = renderToStaticMarkup(React.createElement(ConversationFeed, { entries: state.entries, agent: 'codex', projectId: 'project', live: false, onError() {} }));
  assert.match(standalone, /a reply/); assert.doesNotMatch(standalone, /aria-haspopup|tabindex/);
});

// MessageCard and MessageMenu run here with stand-in hooks, so the handlers and the effect can be driven without a window.
function messageMenuHarness(t, { selection = '', selectionInside = true } = {}) {
  const previous = { window: globalThis.window, document: globalThis.document };
  t.after(() => {
    for (const name of ['window', 'document']) if (previous[name] === undefined) delete globalThis[name]; else globalThis[name] = previous[name];
  });
  const slots = [], listeners = {}, calls = [], focusLog = [];
  let cursor = 0;
  const node = { contains: n => n === 'inside' };
  const hooks = {
    useState: initial => { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], v => { slots[i] = v; }]; },
    useRef: initial => { const i = cursor++; return slots[i] ??= { current: initial }; },
    useEffect: callback => { hooks.effect = callback; },
  };
  globalThis.document = {
    activeElement: { isConnected: true, focus: () => focusLog.push('restored') },
    addEventListener: (type, fn, capture) => { (listeners[type] ??= []).push({ fn, capture }); },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] ?? []).filter(item => item.fn !== fn); },
  };
  globalThis.window = {
    innerWidth: 1000, innerHeight: 800,
    getSelection: () => ({ isCollapsed: !selection, anchorNode: selectionInside ? 'inside' : 'outside', focusNode: selectionInside ? 'inside' : 'outside', toString: () => `  ${selection}  ` }),
    agentrix: { copy: async text => { calls.push(['copy', text]); return { ok: true }; } },
  };
  const { MessageCard, MessageMenu } = loadUI('features/reading/MessageMenu.tsx', { react: hooks });
  const quote = { disabled: null, pick: (who, text) => calls.push(['quote', who, text]) };
  const card = (props = {}) => {
    cursor = 0; slots[1] = { current: node };
    return MessageCard({ id: 'm1', className: 'reading-user', text: 'whole message', who: 'You', quote, onError() {}, children: 'x', ...props });
  };
  const event = (extra = {}) => ({ target: { closest: () => null }, clientX: 300, clientY: 200, prevented: false, preventDefault() { this.prevented = true; }, ...extra });
  const menuItems = (place, props = {}) => {
    cursor = 100; hooks.effect = null;
    const element = MessageMenu({ place, text: 'whole message', who: 'You', quote, onCopy: text => calls.push(['copy', text]), onClose: () => calls.push(['close']), ...props });
    const buttons = [];
    (function walk(n) { if (n?.type === 'button') buttons.push(n); [].concat(n?.props?.children ?? []).forEach(walk); })(element);
    return { element, buttons };
  };
  return { card, event, calls, slots, listeners, menuItems, hooks, focusLog };
}

test('right-clicking a message opens the menu at the pointer; a link, picture, code block or control keeps its own right click', t => {
  const h = messageMenuHarness(t);
  const tree = h.card();
  assert.equal(tree.props.tabIndex, 0);
  const plain = h.event(); tree.props.onContextMenu(plain);
  assert.equal(plain.prevented, true);
  assert.deepEqual(h.slots[0], { x: 300, y: 200, selected: '' });
  for (const tag of ['a', 'img', 'pre', '.reading-code', 'button']) {
    h.slots[0] = null;
    const other = h.event({ target: { closest: selector => selector.split(', ').includes(tag) ? {} : null } });
    h.card().props.onContextMenu(other);
    assert.equal(other.prevented, false, `${tag} keeps its own right click`); assert.equal(h.slots[0], null);
  }
  h.card().props.onContextMenu(h.event({ clientX: 990, clientY: 790 }));
  assert.deepEqual([h.slots[0].x, h.slots[0].y], [1000 - 182 - 8, 800 - 88 - 8], 'kept inside the window');
});

test('the menu key and Shift+F10 open the same menu from the message itself, and only from the message', t => {
  const h = messageMenuHarness(t);
  const tree = h.card();
  const self = { getBoundingClientRect: () => ({ left: 100, top: 50 }) };
  const key = (extra, target = self) => ({ key: 'x', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, target, currentTarget: self, prevented: false, preventDefault() { this.prevented = true; }, ...extra });
  for (const extra of [{ key: 'ContextMenu' }, { key: 'F10', shiftKey: true }]) {
    h.slots[0] = null; const press = key(extra); tree.props.onKeyDown(press);
    assert.equal(press.prevented, true); assert.deepEqual(h.slots[0], { x: 116, y: 66, selected: '' });
  }
  for (const extra of [{ key: 'F10' }, { key: 'Enter' }, { key: 'F10', shiftKey: true, ctrlKey: true }]) {
    h.slots[0] = null; const press = key(extra); tree.props.onKeyDown(press);
    assert.equal(press.prevented, false); assert.equal(h.slots[0], null);
  }
  h.slots[0] = null; tree.props.onKeyDown(key({ key: 'ContextMenu' }, {}));
  assert.equal(h.slots[0], null, 'a control inside keeps the key');
});

test('without a quote action, or a message with no words of its own, the card is plain', t => {
  const h = messageMenuHarness(t);
  for (const props of [{ quote: undefined }, { text: undefined }, { text: '' }]) {
    const tree = h.card(props);
    assert.equal(tree.props.tabIndex, undefined); assert.equal(tree.props.onContextMenu, undefined); assert.equal(tree.props['data-reading-entry'], 'm1');
  }
});

test('the menu has 引用 and 复制 only; with words selected inside the message they act on those words, otherwise on the whole message', t => {
  for (const [selection, expected] of [['picked words', 'picked words'], ['', 'whole message']]) {
    const h = messageMenuHarness(t, { selection });
    h.card().props.onContextMenu(h.event());
    const place = h.slots[0]; assert.equal(place.selected, selection);
    const { element, buttons } = h.menuItems(place);
    assert.equal(element.props.role, 'menu'); assert.match(element.props.className, /\bdropdown\b/, 'the standard dropdown');
    assert.deepEqual(buttons.map(button => button.props.role), ['menuitem', 'menuitem']);
    assert.deepEqual(buttons.map(button => button.props.children.at(-1)), ['Quote', 'Copy']);
    h.calls.length = 0; buttons[0].props.onClick();
    assert.deepEqual(h.calls, [['close'], ['quote', 'You', expected]]);
    h.calls.length = 0; buttons[1].props.onClick();
    assert.deepEqual(h.calls, [['close'], ['copy', expected]]);
  }
});

test('a reply file link opens the message menu with 复制路径, 复制图片路径 for a picture, and nothing more for a link the click refuses', async t => {
  const h = messageMenuHarness(t), settle = () => new Promise(resolve => setImmediate(resolve));
  const on = readingPath => h.event({ target: { closest: selector => selector === '.reading-markdown a[data-reading-path]' ? { dataset: { readingPath } } : selector.split(', ').includes('a') ? {} : null } });
  const paths = { 'docs/notes.md': 'C:\\work\\docs\\notes.md', 'shot.png': '/srv/project/shot.png', 'outside.png': null };
  const pathOf = async target => { h.calls.push(['path of', target]); return paths[target]; };
  for (const [link, label] of [['docs/notes.md', 'Copy path'], ['shot.png', 'Copy picture path'], ['outside.png', null]]) {
    h.calls.length = 0; h.slots[0] = null;
    const event = on(link);
    h.card({ text: 'reply', pathOf }).props.onContextMenu(event);
    assert.equal(event.prevented, true, 'the browser menu does not open on the link');
    await settle();
    const place = h.slots[0], { buttons } = h.menuItems(place);
    assert.deepEqual(buttons.map(button => [].concat(button.props.children).at(-1)), label ? ['Quote', 'Copy', label] : ['Quote', 'Copy']);
    if (!label) continue;
    h.calls.length = 0;
    const { buttons: [, , copyPath] } = h.menuItems(place, { onCopy: (text, isPath) => h.calls.push(['copy', text, isPath]) });
    copyPath.props.onClick();
    assert.deepEqual(h.calls, [['close'], ['copy', paths[link], true]]);
  }
  // Copying a path writes it to the app clipboard and tells 已复制; a plain Copy tells nothing.
  h.calls.length = 0; h.slots[0] = null;
  h.card({ text: 'reply', pathOf }).props.onContextMenu(on('shot.png')); await settle();
  const copy = h.card({ text: 'reply', pathOf }).props.children[1].props.onCopy;
  copy('/srv/project/shot.png', true); await settle();
  assert.deepEqual(h.calls.filter(call => call[0] === 'copy'), [['copy', '/srv/project/shot.png']]);
  assert.equal(h.slots[2], 'Copied');
  // Without pathOf (a user's message, a feed without the reader) a link keeps its own right click.
  const plain = on('docs/notes.md');
  h.card({ text: 'reply' }).props.onContextMenu(plain);
  assert.equal(plain.prevented, false);
});

test('a selection that reaches outside the message is ignored, so the whole message is acted on', t => {
  const h = messageMenuHarness(t, { selection: 'elsewhere', selectionInside: false });
  h.card().props.onContextMenu(h.event());
  assert.equal(h.slots[0].selected, '');
});

test('Copy writes plain text through the app clipboard and reports a failure; Quote is disabled with its reason while the composer is unavailable', async t => {
  const h = messageMenuHarness(t), errors = [];
  window.agentrix.copy = async text => { h.calls.push(['copy', text]); return { ok: false, error: 'no clipboard' }; };
  h.card().props.onContextMenu(h.event());
  const menu = h.card({ onError: error => errors.push(error) }).props.children[1];
  menu.props.onCopy('plain words'); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.calls, [['copy', 'plain words']]); assert.deepEqual(errors, ['no clipboard']);
  const blocked = h.menuItems({ x: 0, y: 0, selected: '' }, { quote: { disabled: 'busy', pick() { throw new Error('must not quote'); } } }).buttons[0];
  assert.equal(blocked.props.disabled, true); assert.equal(blocked.props.title, 'busy');
});

test('Escape and a press outside close the menu, Escape alone (the composer Escape would stop the agent); focus returns', t => {
  const h = messageMenuHarness(t);
  h.menuItems({ x: 0, y: 0, selected: '' });
  const cleanup = h.hooks.effect();
  const key = h.listeners.keydown[0], down = h.listeners.pointerdown[0];
  assert.equal(key.capture, true, 'capture phase, ahead of the composer');
  h.calls.length = 0;
  const other = { key: 'a', prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} };
  key.fn(other); assert.equal(other.prevented, false); assert.deepEqual(h.calls, []);
  const escape = { key: 'Escape', prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  key.fn(escape); assert.deepEqual([escape.prevented, escape.stopped], [true, true]); assert.deepEqual(h.calls, [['close']]);
  h.calls.length = 0; down.fn({ target: 'outside' }); assert.deepEqual(h.calls, [['close']]);
  cleanup(); assert.deepEqual(h.focusLog, ['restored']); assert.equal(h.listeners.keydown.length, 0);
});

test('a sent message shows its quote as a block, in the timeline and while pending', t => {
  const { state, render } = readingHarness(t, [readingEntry('u1', 'user', 10, { text: '> quoted line\n> second\n\nmy question' })]);
  state.pending = [{ id: 'p', role: 'user', text: '> pending quote\n\nmy echo', at: new Date(2026, 9, 17, 16, 20).getTime(), sending: true }];
  const html = render();
  assert.match(html, /<blockquote class="reading-user-quote"><div class="reading-markdown">quoted line\nsecond<\/div><\/blockquote>/);
  assert.match(html, /<blockquote class="reading-user-quote"><div class="reading-markdown">pending quote<\/div><\/blockquote>/);
  assert.match(html, /my question/); assert.match(html, /my echo/);
  assert.doesNotMatch(html, /&gt; quoted|&gt; pending/);
});

test('a sent message read back from the conversation shows whose words its quote carries, a role’s as the lead’s', t => {
  const { render } = readingHarness(t, [readingEntry('u1', 'user', 10, { text: '> **前端**：\n> 按钮已完成。\n\n那就合并吧' }),
    readingEntry('u2', 'user', 11, { text: '> **Codex**：\n> the plan\n\nplease fix' })]);
  const html = render();
  assert.match(html, /<blockquote class="reading-user-quote"><cite class="reading-user-quote-who">前端(?:：|: )<\/cite><div class="reading-markdown">按钮已完成。<\/div><\/blockquote>/);
  assert.match(html, /<blockquote class="reading-user-quote"><cite class="reading-user-quote-who">Codex(?:：|: )<\/cite><div class="reading-markdown">the plan<\/div><\/blockquote>/);
  assert.doesNotMatch(html, /\*\*前端\*\*|\*\*Codex\*\*/, 'the speaker line is never shown raw');
});

test('a sent quote is laid out as Markdown: inline code and lists are not shown raw', t => {
  const { render } = readingHarness(t, [readingEntry('u1', 'user', 10, { text: '> 读了 `parser.cjs`：\n> 1. 第一点\n> 2. 第二点\n\n同意' })],
    { './markdown-escape': require('../src/features/reading/markdown-escape.ts') });
  const html = render();
  assert.match(html, /<blockquote class="reading-user-quote">[\s\S]*<code>parser\.cjs<\/code>[\s\S]*<ol>[\s\S]*<li>第一点<\/li>[\s\S]*<li>第二点<\/li>[\s\S]*<\/blockquote>/);
  assert.doesNotMatch(html, /`parser|1\. 第一点/);
});

test('a locked composer looks locked: no input fill, the quiet divider edge and a readable draft, in theme tokens only', () => {
  const css = readCss('src/features/reading/reading.css'), selector = '.reading-composer:has(textarea:disabled)';
  assertRule(css, selector, { background: 'transparent', 'border-color': 'var(--divider)' });
  assertRule(css, '.reading-composer textarea:disabled', { color: 'var(--text-2)' }, 'the draft kept in it stays readable');
  assert.deepEqual(css.declarations.filter(entry => entry.selector === selector && /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(entry.value)), [], 'tokens only');
});

test('claude: a message Claude Code has queued no longer counts as a leftover input', async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [], paste = window.agentrix.pasteTerminal;
  h.props.onError = error => errors.push(error);
  // The real 2.1.317 screen with one message queued: the queue above the working line, a placeholder in the input.
  h.view.rows = fs.readFileSync(path.join(__dirname, 'fixtures/screens/claude-2-1-317-queue-one.txt'), 'utf8').split(/\r?\n/);
  h.view.records.push({ id: 'queued', role: 'user', text: 'QUEUED_ONE first queued message', at: Date.now(), queued: true });
  window.agentrix.pasteTerminal = (...args) => { delete h.view.rows; return paste(...args); };
  h.render(); h.render();
  assert.equal(h.node.value, '', 'the placeholder is not mirrored into the box');
  h.edit('second while it works'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['second while it works']);
  assert.deepEqual(h.written.map(item => item.text), ['\r'], 'the queue and its placeholder are never cleared');
  assert.equal(h.popup(), undefined); assert.deepEqual(errors, []);
  assert.equal(leftoverNotice(h), undefined); assert.deepEqual(outboxTexts(h), []);
});

test('claude: screenshot 31 queue cards leave room for another send when the queue hint wraps', async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  const first = '目前claude code的阅读模式页面还有一个问题就是信息发不出去提示取回的问题，这个问题很影响体验';
  const second = '可以专门派一个codex的子agent来解决这个问题';
  const third = '必须要和我讲清楚这个问题发生的原因';
  h.view.records = [first, second].map((text, index) => ({ id: 'queued-' + index, role: 'user', text, at: Date.now() + index, queued: true }));
  h.view.rows = [
    '❯ ' + second, '  ctrl+x ctrl+s to', '    send now', '✶ Swooping… (12s)', '────',
    '❯ Press up to edit queued messages', '────', '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
  ];
  window.agentrix.pasteTerminal = (...args) => { delete h.view.rows; return paste(...args); };
  h.render(); h.render();
  assert.equal(h.node.value, '');
  h.edit(third); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.view.records.map(record => [record.text, record.queued]), [[first, true], [second, true], [third, true]]);
  assert.deepEqual(h.pasted.map(item => item.text), [third]);
  assert.deepEqual(h.written.map(item => item.text), ['\r']);
  assert.deepEqual(outboxTexts(h), []);
});

test('claude: a direct paste refused while the terminal has new text waits and retries in order', async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  const { recordScreenPaste } = require('../src/features/terminal/terminal-screen.ts');
  window.agentrix.pasteTerminal = async (id, text, sessionId) => {
    h.view.draft = 'new text typed directly in Claude';
    recordScreenPaste(id, sessionId, text, false);
    window.agentrix.pasteTerminal = paste;
    return { ok: true };
  };
  h.edit('first'); h.press('Enter'); await h.tick(0);
  h.edit('second'); h.press('Enter'); await h.tick(400);
  assert.deepEqual(h.written, []);
  assert.equal(h.view.draft, 'new text typed directly in Claude');
  assert.deepEqual(outboxTexts(h), ['first', 'second']);
  h.view.draft = ''; await h.tick(0); await h.tick(400); await h.tick(0); await h.tick(400);
  assert.deepEqual(h.view.records.map(record => record.text), ['first', 'second']);
  assert.deepEqual(h.pasted.map(item => item.text), ['first', 'second']);
  assert.deepEqual(outboxTexts(h), []);
});

test('Claude suggestions never submit before a composer paste', async t => {
  const { Terminal } = require('@xterm/xterm');
  const registry = require('../src/features/terminal/terminal-screen.ts');
  const terminal = new Terminal({ cols: 80, rows: 8, allowProposedApi: true });
  const suggestion = '另外两路回来后给出逐条异同评价';
  // Screenshot 34 gives the text and appearance. The dim ANSI attribute is a fixture assumption.
  const rows = ['✻ Worked for 9m 36s · done 19:34', '────', `❯ \x1b[2m${suggestion}\x1b[0m`, '────',
    '  ● Fable 5.2 · gitlab_single_pipe · ctx 11%', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
  await new Promise(resolve => terminal.write(rows.join('\r\n'), resolve));
  const h = workingComposerHarness(t, 'claude'), id = h.props.terminal.id;
  window.setTimeout = setTimeout; window.agentrix.screenFacts = () => {};
  registry.setScreenAgent(id, 'claude');
  const unregister = registry.registerScreen(id, terminal, 'session');
  t.after(() => { unregister(); registry.setScreenAgent(id, null); terminal.dispose(); });
  h.view.working = false;
  h.view.rows = registry.readScreen(id).rows;
  h.view.records.push({ id: 'earlier', role: 'user', text: suggestion, at: Date.now() - 5000 });
  const events = [], errors = [];
  h.props.onError = message => errors.push(message);
  const { pasteTerminal, writeTerminal } = window.agentrix;
  window.agentrix.pasteTerminal = (...args) => {
    events.push(['paste', args[1]]);
    delete h.view.rows; // In this fixture the paste replaces the empty input's suggestion.
    return pasteTerminal(...args);
  };
  window.agentrix.writeTerminal = (id, key) => { events.push(['key', key]); writeTerminal(id, key); };
  h.render(); h.render();
  assert.equal(h.node.value, '');
  h.edit('Send only these words'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(events, [['paste', 'Send only these words'], ['key', '\r']]);
  assert.deepEqual(h.view.records.map(record => record.text), [suggestion, 'Send only these words']);
  assert.deepEqual(outboxTexts(h), []); assert.equal(leftoverNotice(h), undefined); assert.deepEqual(errors, []);

  // A picture waits in the box; its send meets our own words in the input and leaves both alone.
  window.agentrix.saveImage = async () => ({ ok: true, value: '/profile/attachments/shot.png' });
  h.view.draft = suggestion; h.edit('Keep this for later');
  const file = { size: 1, arrayBuffer: async () => new ArrayBuffer(1) };
  h.render().props.onPaste({ preventDefault() {}, clipboardData: { getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
  await h.tick(0);
  assert.equal(events.length, 2); assert.deepEqual(errors, []);
  h.press('Enter'); await h.tick(0); await h.tick(0);
  assert.equal(h.view.draft, suggestion); assert.equal(h.node.value, 'Keep this for later');
  assert.equal(events.length, 2);
  assert.match(errors[0], /terminal input still contains a previously sent message/i);
});

test('claude: a message waiting in the outbox goes while Claude Code shows its queue', async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
  h.edit('waited for the dialog'); h.press('Enter'); await h.tick(0);
  h.popup()?.props.onClose();
  h.view.rows = fs.readFileSync(path.join(__dirname, 'fixtures/screens/claude-2-1-317-queue-two.txt'), 'utf8').split(/\r?\n/);
  window.agentrix.pasteTerminal = (...args) => { delete h.view.rows; return paste(...args); };
  h.render(); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['waited for the dialog'], 'the placeholder holds nothing back');
  assert.deepEqual(outboxTexts(h), []);
});

test('claude: clearing the leftover closes its warning popup and sends the waiting message', async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.onError = error => errors.push(error);
  h.view.draft = 'older words';
  h.view.records = [{ id: 'older', role: 'user', text: h.view.draft, at: Date.now(), queued: true }];
  h.render();
  window.agentrix.saveImage = async () => ({ ok: true, value: '/profile/attachments/shot.png' });
  const clipboard = { getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ size: 1, arrayBuffer: async () => new ArrayBuffer(1) }) }] };
  h.render().props.onPaste({ preventDefault() {}, clipboardData: clipboard }); await h.tick(0);
  h.press('Enter'); await h.tick(0); await h.tick(0);
  assert.match(errors[0], /terminal input still contains a previously sent message/i);
  assert.ok(h.popup());
  elements(h.tree()).find(element => element.props.onRemove && element.props.images).props.onRemove(0); h.render();
  h.edit('the next message'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['the next message']);
  assert.deepEqual(h.written, []);
  h.view.draft = ''; await h.tick(0); await h.tick(400); await h.tick(700);
  assert.equal(h.popup(), undefined);
  assert.deepEqual(h.view.records.map(record => record.text), ['older words', 'the next message']);
  assert.deepEqual(h.pasted.map(paste => paste.text), ['the next message']);
  assert.deepEqual(outboxTexts(h), []);
});

for (const action of ['先发送终端里这段', '清空它，再发送新消息']) test(`claude: words of ours left unsubmitted hold the next message until ${action}`, async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.onError = error => errors.push(error);
  h.view.accept = false;
  h.edit('left in the box'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700); await h.tick(30000);
  assert.equal(h.view.draft, 'left in the box'); assert.deepEqual(h.view.records, []);
  h.view.accept = true; const before = h.written.length;
  h.edit('the next message'); h.press('Enter'); await h.tick(0); await h.tick(1000);
  assert.equal(h.written.length, before, 'nothing is written over the leftover'); assert.equal(h.pasted.length, 1);
  assert.equal(h.node.value, ''); assert.deepEqual(outboxTexts(h), ['the next message']);
  assert.equal(h.popup(), undefined); assert.deepEqual(errors, []);
  const notice = leftoverNotice(h);
  assert.equal(notice.title, en['终端输入框里还有一段文字，新消息排在它后面']); assert.equal(notice.text, 'left in the box');
  assert.equal(outboxReason(h), 'The terminal contains an unsent draft. Send or clear that draft first.');
  assert.deepEqual(Object.keys(notice.actions), [en['先发送终端里这段'], en['清空它，再发送新消息']]);
  notice.actions[en[action]].onClick(); await h.tick(80); h.render();
  for (let step = 0; step < 6; step++) await h.tick(700);
  const sent = h.view.records.map(record => record.text);
  if (action === '先发送终端里这段') {
    assert.deepEqual(sent, ['left in the box', 'the next message'], 'the leftover goes first, then the waiting message');
    assert.equal(h.written.some(item => item.text === '\x15'), false);
  } else {
    assert.deepEqual(sent, ['the next message'], 'the leftover is cleared, never sent');
    assert.equal(h.written.filter(item => item.text === '\x15').length, 1);
  }
  assert.deepEqual(h.pasted.map(item => item.text), ['left in the box', 'the next message']);
  assert.deepEqual(outboxTexts(h), []); assert.equal(leftoverNotice(h), undefined);
});

test('claude: the same words still unsubmitted are this message, sent with Enter instead of held', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.accept = false;
  h.edit('send me'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700); await h.tick(30000);
  h.view.accept = true;
  h.edit('send me'); h.press('Enter'); await h.tick(0); await h.tick(700);
  assert.deepEqual(h.view.records.map(record => record.text), ['send me']);
  assert.equal(h.pasted.length, 1, 'never pasted twice'); assert.equal(leftoverNotice(h), undefined); assert.deepEqual(outboxTexts(h), []);
});

test('claude: a second Enter on a draft still settling sends it once', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.pending = true; h.render();
  h.edit('double'); h.press('Enter'); await h.tick(0);
  assert.equal(h.node.value, '', 'the message shows as sent while the frame settles');
  h.press('Enter'); await h.tick(0);
  h.view.pending = false; await h.tick(50);
  for (let step = 0; step < 6; step++) await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['double']);
  assert.deepEqual(h.view.records.map(record => record.text), ['double']); assert.deepEqual(outboxTexts(h), []);
});

test('claude: retyping the same words during a send is a new message, not a repeat', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.edit('again'); h.press('Enter'); await h.tick(0);
  h.edit('again'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['again'], 'an edited box is the owner writing again');
});

test('claude: Shift+Tab reaches the terminal only from a parsed frame', t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.pending = true; h.render();
  assert.equal(h.press('Tab', { shiftKey: true }).prevented, undefined); assert.deepEqual(h.written, []);
  h.view.pending = false; h.render();
  assert.equal(h.press('Tab', { shiftKey: true }).prevented, true); assert.deepEqual(h.written.map(item => item.text), ['\x1b[Z']);
});

for (const via of ['Esc', 'Stop']) test(`claude: ${via} interrupts only a parsed frame without a dialog`, async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.onError = error => errors.push(error);
  const stop = () => via === 'Esc' ? h.press('Escape') : elements(h.tree()).find(node => node.props['aria-label'] === en['中断（Esc）']).props.onClick();
  h.view.pending = true; h.render();
  stop(); await h.advance(0);
  assert.deepEqual(h.written, [], 'nothing while the frame parses');
  h.view.rows = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel']; h.view.pending = false;
  await h.advance(50);
  assert.deepEqual(h.written, [], 'a dialog drawn meanwhile gets no Esc'); assert.deepEqual(errors, [en['终端还没准备好，这次没有中断，请稍后再试。']]);
  delete h.view.rows; h.view.pending = true; h.parsed(false); h.render();
  stop(); await h.advance(0); h.view.pending = false; await h.advance(50);
  assert.deepEqual(h.written.map(item => item.text), ['\x1b'], 'the parsed working frame takes it');
});

test('claude: the leftover actions read the input again; a dialog drawn after the notice gets no key', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.accept = false;
  h.edit('left in the box'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700); await h.tick(30000);
  h.view.accept = true;
  h.edit('the next message'); h.press('Enter'); await h.tick(0); await h.tick(1000);
  const notice = leftoverNotice(h), before = h.written.length;
  h.view.rows = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'];
  for (const label of [en['先发送终端里这段'], en['清空它，再发送新消息']]) { notice.actions[label].onClick(); await h.advance(0); }
  assert.deepEqual(h.written.slice(before), [], 'neither action writes into the dialog');
  delete h.view.rows; h.render();
  const again = leftoverNotice(h);
  assert.equal(again.text, 'left in the box', 'the notice stays while the words do');
  again.actions[en['先发送终端里这段']].onClick(); await h.advance(0);
  assert.deepEqual(h.written.slice(before).map(item => item.text), ['\r']);
});

test('claude: a choice that comes up while the frame settles holds the message unpasted', async t => {
  const h = workingComposerHarness(t, 'claude');
  // A view in a split that is not the selected one opens no popup for the choice, so nothing cancels the send for it.
  h.props.active = false; h.view.pending = true; h.render();
  h.edit('wait for the choice'); h.press('Enter'); await h.tick(0);
  // The host says the CLI waits; the screen still shows the input box.
  h.props.terminal.cliState = { sessionId: 'session', revision: 1, state: 'waiting', updatedAt: Date.now() }; h.render();
  assert.equal(h.popup(), undefined);
  h.view.pending = false; await h.tick(50); await h.tick(1000);
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []);
  assert.deepEqual(outboxTexts(h), ['wait for the choice']);
});

test('claude: a dialog that stops the clearing leaves the message waiting, unpasted', async t => {
  const h = workingComposerHarness(t, 'claude'), write = window.agentrix.writeTerminal;
  h.view.draft = 'typed in the terminal'; h.render(); h.render();
  window.agentrix.writeTerminal = (id, text) => {
    if (text !== '\x15') return write(id, text);
    h.written.push({ id, text }); h.view.rows = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'];
  };
  h.edit('my own message'); h.press('Enter'); await h.tick(0); await h.tick(80); await h.tick(1000);
  assert.deepEqual(h.pasted, [], 'nothing is pasted once the input is gone');
  assert.deepEqual(h.written.map(item => item.text), ['\x15']);
  assert.deepEqual(outboxTexts(h), ['my own message']);
});

test('claude: a waiting message goes once the frame settles, without later output', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['Settings', 'Esc to close']; h.render(); h.render();
  h.edit('after the dialog'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['after the dialog']);
  h.popup()?.props.onClose(); delete h.view.rows; h.view.pending = true; h.render();
  const writes = h.stateWrites();
  h.view.pending = false; h.parsed(); await h.advance(50);
  assert.ok(h.stateWrites() > writes, 'the view asks to look again once the frame is parsed');
  h.render(); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['after the dialog']); assert.deepEqual(outboxTexts(h), []);
});

test('claude: a delayed paste never submits different words that appear after it', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.edit('send me'); h.press('Enter'); await h.tick(0);
  assert.equal(h.pasted.length, 1);
  h.view.draft = 'different terminal draft'; await h.tick(400); await h.tick(700);
  assert.equal(h.view.draft, 'different terminal draft');
  assert.deepEqual(h.written, []);
  assert.deepEqual(outboxTexts(h), ['send me']);
  h.view.draft = ''; await h.tick(30000);
  assert.deepEqual(h.written, []); assert.equal(h.pasted.length, 1);
  assert.deepEqual(outboxTexts(h), ['send me'], 'an empty input after an accepted paste does not justify a second paste');
});

test('claude: a recovered send cannot repaste when its input disappears before Enter', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.edit('only paste once'); h.press('Enter'); await h.tick(0);
  h.view.pending = true; await h.tick(400);
  for (let step = 0; step < 5; step++) await h.tick(500);
  assert.deepEqual(outboxTexts(h), ['only paste once']);
  h.view.pending = false;
  let reads = 0;
  h.view.beforeRead = () => { if (++reads === 3) h.view.draft = ''; };
  h.parsed(false); await h.advance(0, false);
  delete h.view.beforeRead; await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['only paste once']);
  assert.deepEqual(h.written, []);
  assert.deepEqual(outboxTexts(h), ['only paste once']);
});

test('claude: a late parse can finish a paste that wraps inside a word', async t => {
  const h = workingComposerHarness(t, 'claude'), write = window.agentrix.writeTerminal;
  const text = 'Please check reconciliation before replying';
  h.edit(text); h.press('Enter'); await h.tick(0);
  h.view.pending = true; await h.tick(400);
  for (let step = 0; step < 5; step++) await h.tick(500);
  assert.deepEqual(h.written, []);
  h.view.rows = ['────', '❯ Please check reconcilia', '  tion before replying', '────'];
  h.view.pending = false;
  window.agentrix.writeTerminal = (id, key) => { delete h.view.rows; write(id, key); };
  await h.tick(0); await h.tick(700);
  assert.deepEqual(h.view.records.map(record => record.text), [text]);
  assert.deepEqual(h.pasted.map(item => item.text), [text]);
  assert.deepEqual(h.written.map(item => item.text), ['\r']);
});

test('claude: queued words typed again in the terminal are a leftover there, never pasted onto', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.edit('继续'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.view.records.map(record => [record.text, record.queued]), [['继续', true]]);
  h.view.draft = '继续'; h.render(); h.render();
  h.edit('另一条'); h.press('Enter'); await h.tick(0); await h.tick(1000);
  assert.deepEqual(h.pasted.map(item => item.text), ['继续'], 'nothing is pasted onto the owner\'s terminal draft');
  assert.equal(h.view.draft, '继续'); assert.deepEqual(outboxTexts(h), ['另一条']);
  const notice = leftoverNotice(h);
  assert.equal(notice.text, '继续'); assert.equal(notice.title, en['终端输入框里还有一段文字，新消息排在它后面'], 'Claude Code never keeps words it took in its input');
  assert.deepEqual(Object.keys(notice.actions), [en['先发送终端里这段'], en['清空它，再发送新消息']]);
});

test('claude: words the owner cleared from the terminal are never sent again by the safety net', async t => {
  const h = workingComposerHarness(t, 'claude');
  const first = 'left in the box';
  h.view.accept = false;
  h.edit(first); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700); await h.tick(30000);
  h.view.accept = true;
  h.edit('the next message'); h.press('Enter'); await h.tick(0); await h.tick(1000);
  assert.equal(h.view.draft, first); assert.deepEqual(h.view.records, []);
  leftoverNotice(h).actions[en['清空它，再发送新消息']].onClick(); await h.tick(80); h.render();
  for (let step = 0; step < 6; step++) await h.tick(700);
  // The round ends: the agent sits idle well past the echo timeout and the safety net's five seconds.
  h.view.working = false; h.render();
  for (let step = 0; step < 8; step++) await h.tick(10000);
  const sent = h.view.records.map(record => record.text);
  assert.deepEqual(sent, ['the next message'], 'the cleared words go no further than the owner chose');
  assert.equal(h.pasted.filter(item => item.text === first).length, 1, 'the cleared words are not pasted again by the safety net');
});

test('claude: a paste whose frame parses within two seconds is sent, not handed back', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.edit('busy redraws'); h.press('Enter'); await h.tick(0);
  assert.equal(h.pasted.length, 1);
  h.view.pending = true; await h.tick(400); for (let step = 0; step < 20; step++) await h.tick(50);
  h.view.pending = false; await h.tick(50); await h.tick(700);
  assert.deepEqual(h.written.map(item => item.text), ['\r'], 'Enter once the input can be read');
  assert.deepEqual(h.view.records.map(record => record.text), ['busy redraws']);
  assert.equal(h.node.value, '', 'the words are not handed back while they are in the terminal');
});

const stopButton = h => elements(h.tree()).find(node => node.props['aria-label'] === en['中断（Esc）']);
const sentCards = h => elements(h.tree()).find(element => element.props.queued)?.props.prompts ?? [];

test('claude: the Stop button a finished round still shows writes no Esc to the idle prompt', async t => {
  const h = workingComposerHarness(t, 'claude');
  assert.ok(stopButton(h));
  h.view.working = false; h.render();
  assert.ok(stopButton(h), 'the button outlasts the round by a moment');
  stopButton(h).props.onClick(); await h.advance(0); stopButton(h).props.onClick(); await h.advance(0);
  assert.deepEqual(h.written, [], 'two quick clicks open no history menu');
  for (let step = 0; step < 12; step++) await h.advance(50);
  assert.deepEqual(h.written, [], 'nor once the quiet looks are over, and no warning for a round that is over');
  h.press('Escape'); assert.deepEqual(h.written, []);
});

test('claude: a message sent on a half-drawn working frame shows as sent, never in the outbox', async t => {
  const h = workingComposerHarness(t, 'claude');
  // A redraw caught halfway: the spinner row is there, the input box not yet.
  h.view.rows = ['✶ Swooping… (12s)']; h.render();
  h.edit('straight in'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), [], 'the outbox stays empty while the send waits for the input');
  assert.deepEqual(sentCards(h).map(prompt => prompt.text), ['straight in'], 'the conversation shows it as sent');
  assert.equal(h.node.value, ''); assert.deepEqual(h.pasted, []);
  delete h.view.rows; await h.tick(50); await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), ['straight in']);
  assert.deepEqual(h.view.records.map(record => record.text), ['straight in']); assert.deepEqual(outboxTexts(h), []);
});

test('claude: a dialog that comes up instead of the input sends the waiting message to the outbox', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['✶ Swooping… (12s)']; h.render();
  h.edit('hold me'); h.press('Enter'); await h.tick(0);
  h.view.rows = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel']; await h.advance(50); h.render();
  assert.deepEqual(h.pasted, []); assert.deepEqual(h.written, []);
  assert.deepEqual(outboxTexts(h), ['hold me']); assert.deepEqual(sentCards(h), []);
});

// The same words twice: Claude Code queued the first, the second was pasted but its Enter did not take.
async function sameWordsTwice(t) {
  const h = workingComposerHarness(t, 'claude');
  h.edit('继续'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
  h.view.accept = false;
  h.edit('继续'); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700); await h.tick(3000);
  h.view.accept = true;
  assert.deepEqual(h.view.records.map(record => [record.text, record.queued]), [['继续', true]]); assert.equal(h.view.draft, '继续');
  h.edit('另一条'); h.press('Enter'); await h.tick(0); await h.tick(1000);
  return h;
}

test('claude: words in the input are not called sent because the same words are queued', async t => {
  const h = await sameWordsTwice(t), notice = leftoverNotice(h);
  assert.equal(notice.title, en['终端输入框里还有一段文字，新消息排在它后面']);
  assert.deepEqual(Object.keys(notice.actions), [en['先发送终端里这段'], en['清空它，再发送新消息']]);
});

test('claude: clearing the words withdraws only their own card, never the queued one', async t => {
  const h = await sameWordsTwice(t);
  const queuedCard = () => sentCards(h).find(prompt => prompt.text === '继续' && elements(h.tree()).find(element => element.props.queued).props.queued(prompt));
  const before = queuedCard();
  assert.ok(before);
  leftoverNotice(h).actions[en['清空它，再发送新消息']].onClick(); await h.tick(80); h.render();
  for (let step = 0; step < 4; step++) await h.tick(700);
  assert.equal(queuedCard()?.id, before.id, 'the queued message keeps its own card');
  assert.equal(sentCards(h).filter(prompt => prompt.text === '继续').length, 1, 'the cleared copy has none');
});

test('claude: Stop on a half-drawn working frame looks again quietly and then interrupts', async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.onError = error => errors.push(error);
  h.view.rows = ['✶ Swooping… (12s)']; h.render();
  stopButton(h).props.onClick(); await h.advance(0);
  assert.deepEqual(h.written, []);
  delete h.view.rows; await h.advance(50);
  assert.deepEqual(h.written.map(item => item.text), ['\x1b']); assert.deepEqual(errors, [], 'no warning for a frame that finished drawing');
});

const DIALOG = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'Esc to cancel'];
const pickQuote = (h, text) => { elements(h.tree()).find(element => element.props.value?.quote).props.value.quote.pick('Claude Code', text); h.render(); };
const quoteChip = h => elements(h.tree()).find(element => element.type?.name === 'QuoteChip')?.props.quote.excerpt;

test('claude: a new terminal draft holds the outgoing quote exactly once', async t => {
  const h = workingComposerHarness(t, 'claude');
  pickQuote(h, 'quote for one message');
  h.view.pending = true;
  h.edit('first message'); h.press('Enter'); await h.tick(0);
  h.view.draft = 'typed while output was parsing'; h.view.pending = false; h.parsed(false);
  await h.tick(0); assert.deepEqual(h.pasted, []);
  assert.deepEqual(outboxTexts(h), ['> **Claude Code**：\n> quote for one message\n\nfirst message']);
  assert.equal(quoteChip(h), undefined);
  h.edit('second message'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['> **Claude Code**：\n> quote for one message\n\nfirst message', 'second message']);
});

test('claude: what the owner writes and quotes while a message waits stays when that message is held', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['✶ Swooping… (12s)']; h.render();
  h.edit('A first'); h.press('Enter'); await h.tick(0);
  h.edit('B still being written'); pickQuote(h, 'a newer quote');
  h.view.rows = DIALOG; await h.advance(50); h.render();
  assert.deepEqual(outboxTexts(h), ['A first'], 'the held message keeps only the quote it was sent with');
  assert.equal(h.node.value, 'B still being written', 'the new draft is not cleared');
  assert.equal(quoteChip(h), 'a newer quote', 'the newer quote stays for the next message');
});

test('claude: a message held after its wait goes before one sent during it', async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.rows = ['✶ Swooping… (12s)']; h.render();
  h.edit('A first'); h.press('Enter'); await h.tick(0);
  h.edit('B second'); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), ['B second']);
  h.view.rows = DIALOG; await h.advance(50); h.render();
  assert.deepEqual(outboxTexts(h), ['A first', 'B second'], 'first sent, first in the outbox');
});

for (const step of ['waiting for its input', 'clearing the input']) test(`claude: a message whose view goes away while ${step} stays in that conversation's outbox`, async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [], write = window.agentrix.writeTerminal;
  h.props.onError = error => errors.push(error);
  if (step === 'waiting for its input') { h.view.rows = ['✶ Swooping… (12s)']; h.render(); }
  else {
    h.view.draft = 'typed in the terminal'; h.render(); h.render();
    window.agentrix.writeTerminal = (id, text) => { if (text === '\x15') { h.written.push({ id, text }); h.unmount(); return; } write(id, text); };
  }
  h.edit('do not lose me'); h.press('Enter'); await h.tick(0);
  if (step === 'waiting for its input') h.unmount();
  for (let wait = 0; wait < 50; wait++) await h.advance(50);
  assert.deepEqual(h.pasted, []); assert.deepEqual(errors, [en['视图已切换，这条消息还没写进终端，已留在原会话的待发消息里。']]);
  delete h.view.rows; window.agentrix.writeTerminal = write; h.view.draft = 'typed in the terminal';
  h.remount();
  assert.deepEqual(outboxTexts(h), ['do not lose me'], 'the conversation shows it again');
});

for (const frame of ['parses within a second', 'never parses']) test(`claude: a slash command on a frame that ${frame} is typed then, or comes back to the box`, async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.onError = error => errors.push(error);
  h.view.pending = true; h.render();
  h.edit('/status'); h.press('Enter'); await h.tick(0);
  if (frame === 'parses within a second') { await h.tick(300); h.view.pending = false; }
  // Each 20 ms pause of the command's wait is its own timer: step through them.
  for (let wait = 0; wait < 60; wait++) await h.tick(20);
  if (frame === 'parses within a second') {
    assert.deepEqual(h.written.map(item => item.text), ['\x15', '/status', '\r']); assert.deepEqual(errors, []);
  } else {
    assert.deepEqual(h.written, [], 'no key was typed');
    assert.equal(h.node.value, '/status', 'the command is back in the box');
    assert.equal(h.popup(), undefined); assert.deepEqual(errors, [en['终端还没准备好，这条命令没有输入，请稍后再发送。']]);
  }
});

test('claude: Stop on a frame drawn without its spinner row waits for it, then interrupts', async t => {
  const h = workingComposerHarness(t, 'claude'), errors = [];
  h.props.onError = error => errors.push(error);
  // The input box is drawn, the spinner row not yet: this frame alone looks idle.
  h.view.working = false; h.render();
  assert.ok(stopButton(h));
  stopButton(h).props.onClick(); await h.advance(0);
  assert.deepEqual(h.written, []);
  h.view.working = true; await h.advance(50);
  assert.deepEqual(h.written.map(item => item.text), ['\x1b']); assert.deepEqual(errors, []);
});

for (const next of ['other words', 'the same words']) test(`claude: a message that waited behind a send whose Enter did not take gets the leftover notice (${next})`, async t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.accept = false;
  h.edit('first words'); h.press('Enter'); await h.tick(0);
  const second = next === 'other words' ? 'second words' : 'first words';
  h.edit(second); h.press('Enter'); await h.tick(0);
  assert.deepEqual(outboxTexts(h), [second], 'sent while the first send still runs, it waits');
  await h.tick(400); await h.tick(700); await h.tick(3000); h.render();
  assert.equal(h.view.draft, 'first words', 'the first words sit unsubmitted in the input');
  const notice = leftoverNotice(h);
  assert.ok(notice, 'the waiting message does not sit there without a way out');
  assert.equal(notice.text, 'first words');
  assert.deepEqual(Object.keys(notice.actions), [en['先发送终端里这段'], en['清空它，再发送新消息']]);
  assert.deepEqual(outboxTexts(h), next === 'other words' ? [second] : [], 'the same words wait as the notice, not twice');
  h.view.accept = true;
  notice.actions[en['先发送终端里这段']].onClick(); await h.tick(80); h.render();
  for (let step = 0; step < 6; step++) await h.tick(700);
  assert.deepEqual(h.view.records.map(record => record.text), next === 'other words' ? ['first words', 'second words'] : ['first words']);
  assert.deepEqual(outboxTexts(h), []); assert.equal(leftoverNotice(h), undefined);
});

for (const count of [1, 2, 3]) test(`Claude's screenshot 35 hint never becomes a draft with ${count} queued message(s)`, async t => {
  const h = workingComposerHarness(t, 'claude'), paste = window.agentrix.pasteTerminal;
  h.view.records = Array.from({ length: count }, (_, index) => ({ id: `queued-${index}`, text: `queued words ${index}`, role: 'user', at: Date.now(), queued: true }));
  const hint = count === 3 ? '↑ to edit queued messages▏' : 'Press up to edit queued messages' + (count === 2 ? '\u00a0' : '');
  h.view.rows = [...h.view.records.map(entry => '❯ ' + entry.text), '✶ Working…', '────', '❯\u00a0' + hint, '────', '  ⏸ manual mode on'];
  window.agentrix.pasteTerminal = (...args) => { delete h.view.rows; return paste(...args); };
  h.render(); assert.equal(h.render().props.value, '');
  const message = '所以设置中的模型路由 skill 可以删掉了';
  h.edit(message); h.press('Enter'); await h.tick(0);
  assert.equal(leftoverNotice(h), undefined); assert.equal(outboxReason(h), undefined);
  await h.tick(400); await h.tick(700);
  assert.deepEqual(h.pasted.map(item => item.text), [message]);
  assert.deepEqual(h.written.map(item => item.text), ['\r']);
  assert.deepEqual(h.view.records.slice(count).map(({ text, queued }) => ({ text, queued })), [{ text: message, queued: true }]);
  assert.deepEqual(outboxTexts(h), []); assert.equal(leftoverNotice(h), undefined);
});

for (const agent of ['claude', 'codex']) {
  const multiline = 'first line\nsecond line\nlast line';
  test(`${agent}: clear before paste handles a terminal that erases one line per Ctrl+U`, async t => {
    const h = workingComposerHarness(t, agent);
    h.view.clearOneLine = true; h.view.draft = multiline; h.render(); h.render();
    h.edit('new text'); h.press('Enter'); await h.tick(0);
    for (let line = 0; line < 3; line++) await h.tick(80);
    assert.deepEqual(h.written.map(item => item.text), ['\x15', '\x15', '\x15']);
    assert.deepEqual(h.pasted.map(item => item.text), ['new text']);
    await h.tick(400); await h.tick(700);
    assert.deepEqual(h.view.records.map(item => item.text), ['new text']);
  });

  test(`${agent}: clearing a leftover draft removes each line and releases the next message`, async t => {
    const h = workingComposerHarness(t, agent);
    h.view.clearOneLine = true; h.view.retain = true;
    h.edit(multiline); h.press('Enter'); await h.tick(0); await h.tick(400); await h.tick(700);
    h.edit('next message'); h.press('Enter'); await h.tick(0);
    const notice = leftoverNotice(h);
    assert.equal(notice.text, 'first line second line last line');
    h.view.retain = false;
    notice.actions[en['清空它，再发送新消息']].onClick(); await h.tick(0);
    for (let line = 0; line < 3; line++) await h.tick(80);
    await h.tick(400); await h.tick(700);
    assert.deepEqual(h.written.map(item => item.text), ['\r', '\x15', '\x15', '\x15', '\r']);
    assert.deepEqual(h.view.records.map(item => item.text), [multiline, 'next message']);
    assert.equal(leftoverNotice(h), undefined);
  });

  test(`${agent}: clear before paste stops if the owner changes the remaining draft`, async t => {
    const h = workingComposerHarness(t, agent);
    h.view.clearOneLine = true; h.view.draft = multiline; h.render(); h.render();
    h.edit('wait for the owner'); h.press('Enter'); await h.tick(0);
    assert.equal(h.view.draft, 'first line\nsecond line');
    h.view.draft = 'different new terminal text'; await h.tick(80);
    assert.deepEqual(h.written.map(item => item.text), ['\x15']);
    assert.deepEqual(h.pasted, []);
    assert.equal(h.view.draft, 'different new terminal text');
    assert.deepEqual(outboxTexts(h), ['wait for the owner']);
  });
}

test('claude: a screenIdle host signal over an idle frame leaves the composer idle, so Esc writes nothing', t => {
  const h = workingComposerHarness(t, 'claude');
  h.view.working = false; h.parsed();
  h.props.terminal.cliState = { sessionId: 'session', revision: 9, state: 'working', updatedAt: Date.now() + 1000, screenIdle: true };
  h.render();
  h.press('Escape');
  assert.deepEqual(h.written, [], 'Esc is not written into an idle Claude');
  h.view.working = true; h.parsed();
  h.press('Escape');
  assert.deepEqual(h.written.map(item => item.text), [''], 'with the working line back, Esc interrupts');
});
test('Antigravity replies use the Antigravity mark', () => {
  const { AgentMark } = loadUI('features/reading/Timeline.tsx');
  const markup = renderToStaticMarkup(React.createElement(AgentMark, { agent: 'agy' }));
  assert.match(markup, /agent-brand-agy/);
});

test('the terminal buttons open the terminal popup, and what only the command line can settle is said in one sentence with 新建终端', t => {
  const { CliNotice, cliNoticeText } = loadUI('features/reading/CliNotice.tsx');
  const facts = { live: true, unsupported: false, signingIn: false, atShell: false };
  assert.equal(cliNoticeText('Claude Code', facts), null, 'nothing to say while the reading view can do the work');
  for (const [fact, live] of [['unsupported', true], ['signingIn', true], ['atShell', false]]) {
    const text = cliNoticeText('Claude Code', { ...facts, live, [fact]: true });
    assert.match(text, /Claude Code/); assert.doesNotMatch(text, /[一-鿿]/, `${fact}: the sentence has its English words`);
  }
  const calls = [];
  const buttons = elements(CliNotice({ text: 'x', onOpenTerminal: () => calls.push('popup'), onNewTerminal: () => calls.push('new') })).filter(node => node.type === 'button');
  buttons.forEach(button => button.props.onClick());
  assert.deepEqual(calls, ['popup', 'new'], 'one button opens the popup, the other a terminal of the owner’s own');
  assert.equal(elements(CliNotice({ text: 'x' })).filter(node => node.type === 'button').length, 0, 'no way offered that the pane cannot give');

  const h = popupHarness(t, 'claude'), created = [];
  h.props.onNewTerminal = () => created.push('new');
  h.view.frame = { agentVersion: '0.0.1' }; h.render();
  const notice = () => elements(h.tree()).find(node => node.type?.name === 'CliNotice');
  assert.equal(JSON.parse(notice().props.text).unsupported, true, 'a version whose screen cannot be read is said');
  assert.equal(h.popup(), undefined);
  notice().props.onOpenTerminal(); h.render();
  assert.equal(h.popup().props.command, '', 'the live terminal opens in the popup'); assert.deepEqual(h.writes, [], 'and nothing is typed');
  notice().props.onNewTerminal(); assert.deepEqual(created, ['new']);
  // The decision page asks for the popup by terminal id: only this terminal's view answers.
  // The harness's reading-mode stand-in has no event name: the view's request listener is the one added under it.
  const listeners = [];
  window.addEventListener = (type, listener) => { if (type === undefined) listeners.push(listener); }; window.removeEventListener = () => {};
  h.props.terminal = { ...h.props.terminal, id: h.props.terminal.id + '-asked' }; h.render();
  assert.equal(h.popup(), undefined, 'another terminal starts without a popup');
  listeners.at(-1)({ detail: { terminalId: 'someone-else' } }); h.render(); assert.equal(h.popup(), undefined);
  listeners.at(-1)({ detail: { terminalId: h.props.terminal.id } }); h.render(); assert.ok(h.popup());
  h.view.frame = {}; h.props.terminal = { ...h.props.terminal, cliActive: false, shellReady: true, readingHistory: { key: 'k', agent: 'claude', threadId: 't' } }; h.render();
  assert.equal(JSON.parse(notice().props.text).atShell, true, 'a CLI back at its shell is said');
});

// The owner's first message, written in a pane before its CLI ran (the terminal module's LeadStart), is this conversation's to send.
test('the owner’s first message written before the CLI ran waits in the outbox and goes once the input is there, once', async t => {
  const first = require('../src/shared/first-message.ts');
  first.holdFirstMessage('working-claude', '做个登录页');
  const h = workingComposerHarness(t, 'claude');
  h.render(); h.render(); await h.tick(0); await h.tick(400); await h.tick(700);
  assert.equal(first.heldFirstMessage('working-claude'), null, 'taken once');
  assert.deepEqual(h.view.records.map(record => record.text), ['做个登录页']);
  assert.deepEqual(outboxTexts(h), []);
  h.remount(); h.render(); h.render(); await h.tick(0); await h.tick(700);
  assert.deepEqual(h.view.records.map(record => record.text), ['做个登录页'], 'a remount sends nothing again');
});
