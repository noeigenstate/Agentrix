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
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { sourceNodes } = require('./helpers/source-structure.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const en = require('../electron/locales/en.json');
const { withNotes } = require('../src/shared/message-notes.ts');
const outboxLocales = path.join(__dirname, '../locale-additions-outbox.json');
if (fs.existsSync(outboxLocales)) Object.assign(en, JSON.parse(fs.readFileSync(outboxLocales, 'utf8')));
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
    if (Object.hasOwn(overrides, key)) return overrides[key];
    if (name.endsWith('.css')) return {};
    if (key === './VoiceButton') return { VoiceButton: ({ disabled }) => React.createElement('button', { type: 'button', className: 'icon-button voice-button', disabled, 'aria-label': 'Voice input' }) };
    // Every icon renders as a plain svg carrying its class name.
    if (name === '@phosphor-icons/react') return new Proxy({}, { get: () => props => React.createElement('svg', { className: props.className }) });
    if (key === './i18n') return { currentLanguage: () => 'en', t: (text, values = {}) => (en[text] ?? text).replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match) };
    if (key === './time') return loadUI('shared/time.ts', overrides);
    if (key === './platform') return { isMac: true, isLinux: false, isWindows: false };
    if (key === './routing-command.ts') return loadUI('shared/routing-command.ts', overrides);
    if (key === './reply-files') return require('../src/features/reading/reply-files.ts');
    if (key === './reading-paths') return { pathTooltip: () => 'Ctrl+click to show in File Explorer', markReadingPaths() {} };
    if (key === './PathText') return { PathText: ({ text }) => text };
    if (key === './useReadingPaths') return { useReadingPaths: () => ({ ref: (overrides.react || React).useRef(null) }) };
    if (key === './Markdown') return loadUI('features/reading/Markdown.tsx', overrides);
    if (key === './ConversationFeed') return loadUI('features/reading/ConversationFeed.tsx', overrides);
    if (key === './MemoryLine') return loadUI('features/reading/MemoryLine.tsx', overrides);
    if (key === './useLongMarkdown') return loadUI('features/reading/useLongMarkdown.ts', overrides);
    if (key === './useVisibleTail') return loadUI('features/reading/useVisibleTail.ts', overrides);
    if (key === './AttachedFiles') return loadUI('features/reading/AttachedFiles.tsx', overrides);
    if (key === './file-icons') return loadUI('features/files/file-icons.tsx', overrides);
    if (key === './open-attached') return { openAttached: async () => {} };
    if (key === './PendingPromptEntries') return loadUI('features/reading/PendingPromptEntries.tsx', overrides);
    if (key === './ReadingQuote') return loadUI('features/reading/ReadingQuote.tsx', overrides);
    if (key === './MessageMenu') return loadUI('features/reading/MessageMenu.tsx', overrides);
    if (key === './IconButton') return loadUI('shared/IconButton.tsx', overrides);
    if (key === './NativeToast') return loadUI('features/native-session/NativeToast.tsx', overrides);
    if (key === './message-menu') return require('../src/features/reading/message-menu.ts');
    if (key === 'react-dom') return { createPortal: node => node };
    if (key === './message-quote') return require('../src/features/reading/message-quote.ts');
    // Its state is the point of it: every loaded view gets a fresh copy, so no test depends on another's terminals.
    if (key === './Timeline') return loadUI('features/reading/Timeline.tsx');
    if (key === './ResultCard') return loadUI('features/reading/ResultCard.tsx');
    if (key === './ReplyQuote') return loadUI('features/reading/ReplyQuote.tsx', overrides);
    if (key === './user-speaker.ts') return loadUI('features/reading/user-speaker.ts', overrides);
    // No team unless a test gives one: the views here are driven by hand, and the team's own reads are tests/speaker-names.test.cjs's.
    if (key === './useSeatNames.ts') return noTeam[key];
    if (key === './result-round') return require('../src/features/reading/result-round.ts');
    if (key === './image-thumbnail') return require('../src/shared/image-thumbnail.ts');
    if (key === './image-input') return require('../src/features/reading/image-input.ts');
    // Width fitting needs a real box; here the composer shows its longest hint.
    if (key === './useFittingHint') return { ...require('../src/shared/useFittingHint.ts'), useFittingHint: (box, hints) => hints[0] };
    if (key === './useComposerHistory') return loadUI('features/reading/useComposerHistory.ts', overrides);
    if (key === './useCommandPalette') return loadUI('features/reading/useCommandPalette.ts', overrides);
    if (key === './CommandList') return loadUI('features/reading/CommandList.tsx', overrides);
    if (key === './markdown-escape') return require('../src/features/reading/markdown-escape.ts');
    if (key === './pasted-pictures') return require('../src/features/reading/pasted-pictures.ts');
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

test('only a focused project with the activity toggle off omits the status, at every window width, its menu stays, and no card header has a mode toggle', t => {
  const h = projectHeaderHarness(t);
  for (const width of [1600, 1000, 800]) for (const focused of [false, true]) for (const activityOpen of [false, true]) {
    window.innerWidth = width;
    Object.assign(h.props, { focused, activityOpen });
    const nodes = h.render(), visible = !focused || activityOpen;
    const label = `${width}px, focused=${focused}, activityOpen=${activityOpen}`;
    assert.equal(nodes.some(node => node.props.className?.startsWith('status-badge')), visible, `status: ${label}`);
    // There is no terminal / reading switch anywhere: a conversation pane always reads.
    assert.equal(nodes.some(node => node.props.label === '切换到终端' || node.props.label === '阅读视图：按文档排版显示对话'), false, `no mode toggle: ${label}`);
    assert.equal(nodes.some(node => node.props.className === 'panel-menu-anchor'), true, `more menu: ${label}`);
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
  // The button stays, so the menu closes once the render that hid the actions is done.
  const closedMenu = () => {
    h.render();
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

// The messages not in the conversation yet are the feed's inserts, one card each, placed by time: the tests read them as one card holding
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

const readingEntry = (id, role, minute, extra = {}) => ({ id, role, at: new Date(2026, 9, 17, 16, minute).getTime(), ...extra });
const readingTool = (id, minute, extra = {}) => readingEntry(id, 'tool', minute, { tool: { kind: 'command', tool: 'shell', target: id, done: true, failed: false, ...extra } });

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

const thumbnails = images => images.map(image => `data:image/png;base64,${image}`);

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

test('pictures beside the card of a video or a file take the small size they have above the message box; alone, and as the sheets of a video, they stay large', () => {
  const css = readCss('src/features/reading/pending-prompts.css'), small = { 'max-width': '64px', 'max-height': '40px' };
  assertRule(css, ':is(.reading-attachments .reading-user-images, .reading-user-images:has(~ :is(.attached-card, .attached-files))) img', small);
  assertRule(css, '.reading-user-images img', { 'max-width': '220px', 'max-height': '140px' });
  const { UserMessage } = loadUI('features/reading/PendingPromptEntries.tsx', { './Markdown': { Markdown: ({ text }) => text } });
  const text = withNotes('look', { clip: null, files: [{ name: 'a.pdf', size: 1, path: 'C:\\a.pdf' }] }, 1);
  assert.match(renderToStaticMarkup(React.createElement(UserMessage, { text, images: thumbnails(['AA', 'BB']) })), /<div class="reading-user-images">.*<\/div><ul class="attached-files"/, 'the card follows as a sibling');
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
  assert.deepEqual(drawn(conversationTurns(blocks(entries, true), 0, true)), ['u', ['a']]);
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
  const turns = conversationTurns(blocks(entries, true), 0, true);
  assert.deepEqual(turns.map(turn => turn.kind === 'agent' ? turn.blocks.filter(block => block.kind === 'message').map(block => block.entry.id) : turn.kind),
    ['user', ['p1', 'p2', 'a1'], ['a2']], 'the owner’s question, its answer, then the answer to the notice, each its own turn; the notice draws nothing');
  const notices = [roleNotice('w1', 31), roleNotice('w2', 31)];
  assert.deepEqual(conversationTurns(blocks([...releaseRound(), ...notices, readingEntry('a2', 'assistant', 32, { text: 'seen' })], true), 0, true).length, 3,
    'two notices typed in together begin one round');
});

test('a result carries the messages it answers: one sent mid-turn joins the round, one an answer in words came after does not', () => {
  const pictures = ['data:image/png;base64,AA'], owner = { kind: 'owner' }, system = { kind: 'system' };
  const entries = [readingEntry('u1', 'user', 1, { text: 'first' }), readingEntry('a1', 'assistant', 2, { text: 'old reply' }),
    readingEntry('u2', 'user', 3, { text: '[Image #25] build it', images: pictures, sender: owner }), roundEdit('e', 4),
    readingEntry('q', 'user', 4, { text: 'yes', answer: true }), readingEntry('u3', 'user', 5, { text: 'also this', sender: system, joined: true }), roundEdit('f', 6),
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
  const line = html => html.match(/result-failure-line[^>]*>(.*?)<\/(?:p|summary)>/)[1].replace(/<[^>]*>/g, '');
  assert.equal(line(row(failed({}))), 'npm test failed', 'the step that failed is told where the answer would be'); assert.doesNotMatch(row(failed({})), /<details/, 'said whole, it has nothing to open');
  const said = latestResult([ask, readingTool('npm test', 3, { failed: true, output: '\n  3 tests failed in reading-ui\nstack' })], idle);
  assert.equal(line(row(said)), 'npm test failed: 3 tests failed in reading-ui', 'with the first line it printed');
  const script = 'cd /work/app\nfor file in *.log; do\n  wc -l "$file"\ndone', long = row(latestResult([ask, readingTool(script, 3, { failed: true })], idle));
  assert.equal(line(long), 'cd /work/app… failed', 'a script is named by its first line'); assert.match(long, /^(?:(?!<details open).)*<details class="result-failure"><summary/s, 'closed until the reader opens it');
  assert.match(long.split('</summary>')[1], /wc -l/, 'the whole command is behind the line');
  assert.equal(line(row(latestResult([ask, readingTool('npm test -- a.test.cjs', 3, { failed: true, phrase: '运行测试' })], idle))), `${en['运行测试']} failed`, 'a step with a phrase is named by it');
  const css = readCss('src/features/reading/result-card.css');
  assertRule(css, '.result-failure-line', { display: 'flex', overflow: 'hidden', 'white-space': 'pre' }); assertRule(css, '.result-failure-step', { overflow: 'hidden', 'text-overflow': 'ellipsis' });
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
  assert.match(pictures, /<b class="reply-quote-who">Me: <\/b><span class="is-quiet">1 picture<\/span>/, 'only pictures: their count, never an empty line');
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
  assert.match(notice, /^<div class="reply-quote is-system">/); assert.match(notice, /<b class="reply-quote-who">Kapelo notice: <\/b>角色「执行」已结束/); assert.doesNotMatch(notice, /Me:|You/);
  const two = quote([ask('a', 'make it a menu', { sender: { kind: 'owner' } }), ask('b', 'shorter text too', { inserted: true })]);
  assert.equal((two.match(/<b class="reply-quote-who">Me: <\/b>/g) || []).length, 2, 'each message of a merged quote says whose it is');
  assert.match(two, /<div class="reply-quote-item is-multi" data-ask="b"><span class="reply-quote-meta">23:57<em>Added mid-turn<\/em><\/span>/);
  const mixed = quote([ask('o', 'which colour?'), ask('p', 'check this change', { sender: { kind: 'planner' } })]);
  assert.match(mixed, /^<div class="reply-quote is-system">/, 'a quote with a message that was not the owner’s keeps its own look');
  assert.match(mixed, /Me: <\/b>which colour\?[\s\S]*Main model: <\/b>check this change/);
  assert.equal(quote([ask('e', '  ')]), '', 'nothing to quote, no quote');
  assert.match(quote([ask('q', '> which one?')]), /Me: <\/b>which one\?<\/span>/, 'a message of nothing but a quoted line reads as that line');
  const css = readCss('src/features/reading/reading-quote.css');
  assertRule(css, '.reply-quote', { background: 'var(--soft)', 'border-radius': 'var(--radius-control)', 'font-size': 'calc(var(--fs-ui) * var(--reading-text))', color: 'var(--text-2)' },
    'a soft well hugging the quieter words');
  assertRule(css, '.reply-quote.is-system', { outline: '1px dashed var(--border)' });
  assertRule(css, '.reply-quote-thumb', { width: '48px', height: '48px', 'border-radius': 'var(--radius-control)' });
  assertRule(css, '.reply-quote-text > span', { '-webkit-line-clamp': '2' });
  for (const words of ['我', '：', '中途补充', '{count} 张图片', 'Kapelo 通知', '跳到原消息', '图片未保留', '开始 {time}', '开始 · 进行中']) {
    assert.ok(words in en, `${words} has an English translation`);
  }
});

test('a quote goes back to its message at once when motion is off, or reduced by the system under “system”, and lights it a moment either way', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reduce = false;
  const root = { dataset: {} }, scrolled = [], lit = [];
  stubGlobals(t, { CSS: { escape: text => text }, document: { documentElement: root }, matchMedia: () => ({ matches: reduce }) });
  const message = { dispatchEvent() {}, scrollIntoView: ({ behavior }) => scrolled.push(behavior),
    classList: { add: name => lit.push(name), remove: name => lit.push(`-${name}`) } };
  const feed = { querySelector: selector => selector === '[data-reading-entry="u"]' ? message : null };
  const hooks = { useState: initial => [initial, () => {}], useRef: initial => ({ current: initial }), useLayoutEffect() {} };
  const { ReplyQuote } = loadUI('features/reading/ReplyQuote.tsx', { ...noTeam, react: hooks });
  const words = { closest: selector => selector === '[data-ask]' ? { dataset: { ask: 'u' } } : null };
  const click = () => ReplyQuote({ asks: [{ id: 'u', text: 'which colour?', at: 0 }], projectId: 'p' }).props.onClick({ target: words, currentTarget: { closest: () => feed } });
  for (const [motion, system] of [['smooth', true], ['off', false], ['system', true], ['system', false]]) { root.dataset.motion = motion; reduce = system; click(); t.mock.timers.tick(1200); }
  assert.deepEqual(scrolled, ['smooth', 'instant', 'instant', 'smooth'], 'the app’s setting decides, and the system only under “system”');
  assert.deepEqual(lit, Array(4).fill(['is-flash', '-is-flash']).flat(), 'the still background marks the message for the same moment');
});

test('a quote’s message above what a long conversation draws is brought in page by page, then lit; with no page left nothing is asked', async t => {
  let pages = 0, last = 3;
  let shown;
  const lit = [], lighted = new Promise(resolve => { shown = resolve; });
  const message = { dispatchEvent() {}, scrollIntoView() {}, classList: { add: name => { lit.push(name); shown(); }, remove() {} } };
  const earlier = { click: () => { pages++; } };
  const feed = { isConnected: true, querySelector: selector => selector.startsWith('[data-reading-entry') ? pages === 3 ? message : null : pages < last ? earlier : null,
    querySelectorAll: () => Array(pages) };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubGlobals(t, { CSS: { escape: text => text }, document: { documentElement: { dataset: {} } }, matchMedia: () => ({ matches: false }), requestAnimationFrame: () => 0 });
  const hooks = { useState: initial => [initial, () => {}], useRef: initial => ({ current: initial }), useLayoutEffect() {} };
  const { ReplyQuote } = loadUI('features/reading/ReplyQuote.tsx', { ...noTeam, react: hooks });
  const click = () =>
    ReplyQuote({ asks: [{ id: 'u', text: 'which colour?', at: 0 }], projectId: 'p' }).props.onClick({ target: { closest: () => null }, currentTarget: { closest: () => feed } });
  click(); await lighted; assert.deepEqual([pages, lit], [3, ['is-flash']]);
  pages = 0; last = 0; click(); await null; assert.deepEqual([pages, lit.length], [0, 1]);
});

test('a message lit again is lit for its whole moment from the last jump', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  stubGlobals(t, { CSS: { escape: text => text }, document: { documentElement: { dataset: {} } }, matchMedia: () => ({ matches: false }) });
  const lit = new Set(), message = { dispatchEvent() {}, scrollIntoView() {}, classList: { add: name => lit.add(name), remove: name => lit.delete(name) } };
  const hooks = { useState: initial => [initial, () => {}], useRef: initial => ({ current: initial }), useLayoutEffect() {} };
  const { ReplyQuote } = loadUI('features/reading/ReplyQuote.tsx', { ...noTeam, react: hooks });
  const jump = () => ReplyQuote({ asks: [{ id: 'u', text: 'which colour?', at: 0 }], projectId: 'p' }).props
    .onClick({ target: { closest: () => null }, currentTarget: { closest: () => ({ querySelector: () => message }) } });
  jump(); t.mock.timers.tick(900); jump(); t.mock.timers.tick(1199); assert.equal(lit.has('is-flash'), true);
  t.mock.timers.tick(1); assert.equal(lit.has('is-flash'), false);
});

// The one function every copy button and the message menu tell their copy with.
test('only the newest copy at a place counts: its moment starts anew, an older failure changes nothing, and a call that throws or rejects takes 已复制 back with the reason', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { copyTold } = require('../src/features/reading/useStickToBottom.ts'), answers = [], errors = [], place = {};
  let told = false, copy = () => new Promise((resolve, reject) => answers.push({ resolve, reject }));
  stubGlobals(t, { window: { agentrix: { copy: text => copy(text) } } });
  const press = () => copyTold(place, 'words', now => { told = now; }, error => errors.push(error)), settle = async () => { for (let turn = 0; turn < 20; turn++) await null; };
  press(); assert.equal(told, true, 'at once'); t.mock.timers.tick(1000); press(); t.mock.timers.tick(1399); assert.equal(told, true);
  answers[0].resolve({ ok: false, error: 'stale' }); await settle(); assert.deepEqual([told, errors], [true, []]);
  t.mock.timers.tick(1); assert.equal(told, false);
  press(); answers[2].resolve({ ok: false, error: 'busy' }); await settle(); assert.deepEqual([told, errors], [false, ['busy']]);
  press(); answers[3].reject(new Error('gone')); await settle(); assert.deepEqual([told, errors], [false, ['busy', 'gone']]);
  copy = () => { throw new Error('no bridge'); }; press(); await settle(); assert.deepEqual([told, errors.at(-1)], [false, 'no bridge']);
  const { readFileSync } = require('node:fs');
  for (const file of ['ConversationFeed', 'MessageMenu', 'ResultCard']) {
    const source = readFileSync(path.join(__dirname, `../src/features/reading/${file}.tsx`), 'utf8');
    assert.match(source, /copyTold\(/); assert.doesNotMatch(source, /agentrix\.copy\(/, `${file} has no copy of its own`);
  }
});

test('the feed draws from the groups a view hands it and groups nothing again; without them it groups the entries itself', t => {
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' }, compatMode: 'CSS1Compat', getElementById: () => null } });
  const visibleTail = require('../src/features/reading/useVisibleTail.ts');
  let grouping = 0;
  const counted = { ...visibleTail, blocks: (...args) => { grouping++; return visibleTail.blocks(...args); } };
  const { ConversationFeed, ConversationDecorations } = rendererLoader({ ...noTeam, './useVisibleTail': counted, './Markdown': { Markdown: ({ text }) => text },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/reading/ConversationFeed.tsx');
  const entries = [{ id: 'u1', role: 'user', text: 'make it blue', at: 1 }, { id: 'a1', role: 'assistant', text: 'Done: it is blue.', at: 2 }];
  const reader = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };
  const draw = grouped => renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: reader },
    React.createElement(ConversationFeed, { entries, grouped, agent: 'codex', projectId: 'p', live: false, onError() {} })));
  const own = draw(undefined);
  assert.deepEqual([/make it blue[\s\S]*it is blue/.test(own), grouping], [true, 1]);
  const groups = visibleTail.blocks(entries, true);
  assert.deepEqual([draw(groups), grouping], [own, 1], 'the same conversation, grouped once by the view that handed it over');
});

test('a message main cut for size closes in English, and 复制 / 引用 take it as shown; the record keeps main’s words', t => {
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' }, compatMode: 'CSS1Compat', getElementById: () => null } });
  const cards = [];
  const { ConversationFeed } = rendererLoader({ ...noTeam, './Markdown': { Markdown: ({ text }) => text },
    './MessageMenu': { MessageCard: ({ text, children }) => { cards.push(text); return React.createElement(React.Fragment, null, children); } },
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/reading/ConversationFeed.tsx');
  const cut = '（内容过大，其余部分已省略）', english = en['（内容太长，为避免界面卡顿只显示了开头；完整内容仍保存在对话记录里）'];
  const entries = [{ id: 'u1', role: 'user', text: `make it blue\n${cut}`, at: 1 }, { id: 'a1', role: 'assistant', text: cut, at: 2 },
    { id: 'a2', role: 'assistant', text: `said ${cut} mid-line`, at: 3 }];
  const markup = renderToStaticMarkup(React.createElement(ConversationFeed, { entries, agent: 'codex', projectId: 'p', live: false, onError() {} }));
  assert.ok(english && !markup.includes(`\n${cut}`) && markup.includes(`make it blue\n${english}`), markup);
  assert.deepEqual(cards, [`make it blue\n${english}`, english, `said ${cut} mid-line`], 'only a closing line is main’s note; mid-line it is the message’s own words');
  assert.equal(entries[0].text, `make it blue\n${cut}`);
});

test('the owner’s bubble drops the [Image #N] words of a picture shown under it and keeps those of one that is not', () => {
  const { UserMessage } = loadUI('features/reading/PendingPromptEntries.tsx', { './Markdown': { Markdown: ({ text }) => text } });
  const { unavailable } = require('../electron/picture-values.json');
  const bubble = (text, images) => renderToStaticMarkup(React.createElement(UserMessage, { text, images }));
  assert.match(bubble('[Image #25]这种好像是没有正确渲染', ['data:image/png;base64,AA']), /<p class="is-folded">这种好像是没有正确渲染<\/p>/);
  assert.match(bubble('[Image #25] look', [unavailable]), /<p class="is-folded">\[Image #25\] look<\/p>/, 'a picture that cannot be shown keeps its words');
  assert.match(bubble('[Image #25] look', []), /\[Image #25\] look/, 'no picture recorded: the words say there was one');
});

test('the reading view keeps two vertical lines: the avatars and the reply text edge; the composer spans the column, equally far from both sides', () => {
  const flow = readCss('src/features/reading/reading-flow.css');
  const css = readCss('src/features/reading/reading.css');
  const card = readCss('src/features/reading/result-card.css');
  const narrow = css.rule('.reading-view', '@container (max-width: 480px)');
  assert.partialDeepStrictEqual(narrow, { '--reading-inset': '0px', '--turn-pad': '0px' }, 'in a card narrower than 480px the content edge is the avatars edge');
  assertRule(flow, '.reading-step-body > .reading-turn', { 'margin-left': 'calc(var(--reading-inset) - var(--step-lead) - var(--turn-pad))' });
  assertRule(flow, '.reading-assistant', { padding: '0 0 0 var(--turn-pad)' });
  assertRule(flow, '.reading-turn-tools', { position: 'relative', 'min-width': '0', 'padding-left': 'var(--turn-pad)' }, 'the pill starts on the content edge');
  assert.deepEqual(flow.blocks.filter(({ selectors }) => selectors.some(selector => /\.reading-turn-tools.*::before|\.reading-turn-mark|\.reading-tool-icon/.test(selector))), [],
    'a tool group has no icon or rail, and its opened rows no kind icon: the pill and the state marks alone');
  assertRule(flow, '.reading-turn > .reading-status', { 'margin-left': 'var(--turn-pad)' });
  assertRule(flow, '.reading-step-body > .reading-status', { 'margin-left': 'calc(var(--reading-inset) - var(--step-lead))' });
  assertRule(css, '.reading-composer', { margin: '4px var(--reading-edge-right) 16px var(--reading-edge-left)' });
  assertRule(css, '.reading-attachments', { display: 'flex', 'align-items': 'center', gap: '8px', margin: '0 var(--reading-edge-right) 8px var(--reading-edge-left)' });
  assertRule(css, '.reading-view', { '--reading-left': 'calc(24px + var(--reading-em))', '--reading-right': 'calc(24px + var(--reading-em))',
    '--reading-edge-left': 'calc(var(--reading-pad-left) + var(--reading-gutter))', '--reading-edge-right': 'calc(var(--reading-pad-right) + var(--reading-gutter))' },
    'the composer starts on the avatars\' edge and ends on the column\'s right edge, where your messages and the report cards end: as far from the left side of the panel as from the right');
  assert.equal(css.rule('.reading-view')['--reading-pad-left'].replace('left', 'right'), css.rule('.reading-view')['--reading-pad-right'], 'the column is centred: both sides are padded alike');
  assertRule(card, '.result-sub, .result-evidence, .result-actions', { 'box-sizing': 'border-box', 'padding-left': 'var(--turn-pad)' });
  assert.equal(card.rule('.result-sub, .result-evidence, .result-actions')['padding-right'], undefined, 'the result rows end on the column\'s right edge too');
  assertRule(card, '.result-failure', { margin: '0 0 0 var(--turn-pad)' });
  assertRule(css, '.reading-content', { gap: '16px' }, 'rounds are told apart by space');
  assertRule(css, '.reading-step.is-user:not(:first-child)', { 'margin-top': 'var(--space-6)' });
});

test('the save-as channel is registered in the main process, the preload and the types', async () => {
  const handlers = new Map(), calls = [], writes = [];
  const saveDialog = { canceled: false, filePath: 'chosen' }, window = {};
  const { saveDialogOptions, saveTarget } = require('../electron/image-save.cjs');
  registerImageSave({ findProject: id => ({ kind: id === 'ssh' ? 'ssh' : 'local' }), isGeneratedImage: file => file === 'fixture.png',
    fs: { promises: { stat: async () => ({ isFile: () => true }),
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
    const { buttons: [, , copyPath] } = h.menuItems(place, { onCopy: text => h.calls.push(['copy', text]) });
    copyPath.props.onClick();
    assert.deepEqual(h.calls, [['close'], ['copy', paths[link]]]);
  }
  // Copying writes to the app clipboard and tells 已复制 in the same frame, before main has answered.
  h.calls.length = 0; h.slots[0] = null;
  h.card({ text: 'reply', pathOf }).props.onContextMenu(on('shot.png')); await settle();
  const copy = h.card({ text: 'reply', pathOf }).props.children[1].props.onCopy;
  copy('/srv/project/shot.png'); assert.equal(h.slots[2], 'Copied'); await settle();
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
  assert.equal(h.slots[2], '', 'a copy that failed takes its 已复制 back');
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

test('a locked composer looks locked: no input fill, the quiet divider edge and a readable draft, in theme tokens only', () => {
  const css = readCss('src/features/reading/reading.css'), selector = '.reading-composer.is-locked';
  assertRule(css, selector, { background: 'transparent', 'border-color': 'var(--divider)' });
  assertRule(css, '.reading-composer textarea:disabled', { color: 'var(--text-2)' }, 'the draft kept in it stays readable');
  assert.deepEqual(css.declarations.filter(entry => entry.selector === selector && /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(entry.value)), [], 'tokens only');
});

test('Antigravity replies use the Antigravity mark', () => {
  const { AgentMark } = loadUI('features/reading/Timeline.tsx');
  const markup = renderToStaticMarkup(React.createElement(AgentMark, { agent: 'agy' }));
  assert.match(markup, /agent-brand-agy/);
});

test('a long reply reads at a comfortable measure, its headings by size and space, and wide content scrolls inside the reply', () => {
  const css = readCss('src/features/reading/reading.css');
  assert.equal(css.rule('.reading-view')['--reading-max'], 'clamp(800px, 84%, 1200px)', 'the column widens with the panel between 800px and 1200px');
  const heading = css.rule('.reading-markdown :is(h1, h2, h3, h4, h5, h6)');
  assert.deepEqual([heading.border, heading.padding], ['0', '0'], 'a heading has no left line: that is the quote\'s mark');
  assert.match(css.rule('.reading-markdown blockquote')['border-left'], /^2px solid/);
  const size = token => `calc(var(--fs-${token}) * var(--reading-text))`;
  assert.deepEqual([css.rule('.reading-markdown h1'), css.rule('.reading-markdown h2'), heading].map(rule => rule['font-size']), [size('verdict'), size('body'), size('ui')],
    'a section’s heading is no larger than the words, so the conclusion is the largest line');
  assertRule(css, '.reading-markdown :is(h4, h5, h6)', { color: 'var(--text-2)' });
  assertRule(css, '.reading-markdown :not(pre) > code', { color: 'inherit', padding: '0 .3em', background: 'var(--quiet-ground)' }, 'inline code is a quiet tint in the words\' ink');
  assertRule(css, '.reading-markdown a', { 'overflow-wrap': 'anywhere' });
  assertRule(css, '.reading-markdown', { 'overflow-wrap': 'anywhere', 'min-width': '0' });
  assertRule(css, '.reading-markdown table', { display: 'block', 'container-type': 'inline-size scroll-state', 'overflow-x': 'auto' });
  assertRule(css, '.reading-code pre', { 'overflow-x': 'auto' });
  assertRule(css, '.reading-markdown .reading-math-display', { 'max-width': '100%', 'overflow-x': 'auto' });
  const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
  const url = 'https://example.com/' + 'a'.repeat(200) + '?q=1&r=2';
  assert.match(readingMarked.parse(url), new RegExp(`href="${url.replace(/[?&]/g, match => match === '&' ? '&amp;' : '\\?')}"`), 'a bare address keeps its whole href');
});

test('a reply’s gaps come from one scale: 4 in a group and under a small heading, 8 under a section’s, 12 between blocks, 16 above a small heading, 24 above a section', () => {
  const css = readCss('src/features/reading/reading.css'), reply = name => `.reading-markdown ${name}`;
  const gaps = { p: '0 0 var(--space-3)', ul: '0 0 var(--space-3)', ol: '0 0 var(--space-3)', li: '0 0 var(--space-1)', 'li > p': '0 0 var(--space-1)',
    'li > :is(ul, ol)': 'var(--space-1) 0 0', table: 'var(--space-3) 0', blockquote: 'var(--space-3) 0', hr: 'var(--space-4) 0',
    ':is(h1, h2, h3, h4, h5, h6)': 'var(--space-4) 0 var(--space-1)', h1: 'var(--space-6) 0 var(--space-2)', h2: 'var(--space-6) 0 var(--space-2)' };
  for (const [name, margin] of Object.entries(gaps)) assertRule(css, reply(name), { margin });
  assertRule(css, '.reading-code', { margin: 'var(--space-3) 0' });
  // The room's report, talk and questions set their own gaps at these weights, in sheets that come later: a heavier selector here would undo them.
  assert.deepEqual(css.blocks.filter(({ selectors, properties }) => properties.margin && selectors.some(name => /^\.reading-markdown .*:is\(li\b/.test(name))), []);
});

test('inside the reading view the feed takes the view’s type and edges, so a focused project’s size and a narrow card’s edge reach the words', () => {
  const own = ['--reading-inset', '--turn-pad', 'font', 'font-size'];
  for (const name of ['reading.css', 'reading-flow.css']) {
    const set = readCss(`src/features/reading/${name}`).declarations.filter(({ property, selectors }) => own.includes(property)
      && selectors.some(selector => /\.conversation-feed\b[^ ]*\)?$/.test(selector)));
    assert.deepEqual(set.filter(({ selector }) => selector !== '.conversation-feed:where(:not(.reading-view *))'), [], name);
  }
});

// From 150% scale Chromium composites every scroller; text on a layer with no opaque background of its own loses its sub-pixel (ClearType) edges.
test('every scroller of words paints an opaque background that scrolls with its content, so its text keeps sub-pixel edges at any scale', () => {
  const reading = readCss('src/features/reading/reading.css'), flow = readCss('src/features/reading/reading-flow.css');
  for (const [sheet, selector] of [[reading, '.reading-scroll'], [reading, '.reading-markdown table'], [reading, '.reading-code pre'], [reading, '.reading-choice'],
    [reading, '.reading-choice-context'], [reading, '.reading-commands.is-inline'], [reading, '.reading-composer textarea'], [reading, '.reading-outbox > :is(ul, ol)'],
    [flow, '.reading-tools-tree li > .reading-tool-output']]) {
    const rule = sheet.rule(selector), paint = `${rule.background} ${rule['background-attachment'] ?? ''}`;
    assert.match(paint, /\blocal\b/, `${selector} scrolls its background with its words`);
    assert.doesNotMatch(paint, /transparent/, `${selector} has a background of its own`);
  }
  // The fades over the conversation's edges are the surface's colour: the card's over a project in focus washed its top lines grey.
  assert.match(reading.rule('.reading-scroll-area::before').background, /^linear-gradient\(var\(--reading-surface\), transparent\).+linear-gradient\(transparent, var\(--reading-surface\)\)/);
  assert.equal(reading.rule('.reading-view').background, 'var(--reading-surface)');
  assert.equal(reading.rule('.focus-mode .reading-view')['--reading-surface'], 'var(--bg-app)');
});

test('a table is lines only, as wide as the reply; a code block is a soft ground without an edge, its words at 4.5:1; lists are grey', () => {
  const reading = readCss('src/features/reading/reading.css'), themes = readCss('src/shared/styles/themes.css'), reply = name => reading.rule(`.reading-markdown ${name}`);
  assert.deepEqual([reply('table').border, reply('table')['border-radius'], reply('tbody tr:hover > td')], [undefined, undefined, undefined]);
  assertRule(reading, '.reading-markdown table', { 'border-collapse': 'separate', 'font-variant-numeric': 'tabular-nums' });
  assertRule(reading, '.reading-markdown table::before', { display: 'table-caption', width: '100cqi' }, 'its lines reach the reply’s right edge');
  assertRule(reading, '.reading-user .reading-markdown table', { 'container-type': 'normal', width: 'fit-content' }, 'your message still hugs its table');
  assertRule(reading, '.reading-markdown :is(th, td)', { 'border-bottom-width': '1px' });
  assertRule(reading, '.reading-markdown :is(th, td):first-child', { 'padding-left': '0' });
  assertRule(reading, '.reading-markdown th', { 'font-weight': 'var(--fw-regular)', color: 'var(--text-2)', 'white-space': 'nowrap' });
  assert.deepEqual([reply('th').background, reply('th')['text-align']], [undefined, undefined], 'a head keeps its column\'s alignment (align="right" over numbers)');
  assert.equal(reading.rule('.reading-code').border, undefined);
  assertRule(reading, '.reading-code pre', { padding: '0 var(--space-4) var(--space-3)' }, 'a diff’s rows are counted from the top (code-paint.ts)');
  assert.deepEqual([reply('ul > li::before').background, reply('ol > li::marker').color], ['var(--text-3)', 'var(--text-2)']);
  assert.deepEqual(reading.declarations.filter(({ property }) => /^--list-/.test(property)), [], 'no agent colours its lists');
  const hex = (value, tokens) => { const name = /^var\((--[\w-]+)\)$/.exec(value)?.[1]; return name ? hex(tokens[name], tokens) : value; };
  const rgb = value => value.slice(1).match(/../g).map(c => parseInt(c, 16) / 255);
  const lum = color => color.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const [, share] = /^color-mix\(in srgb, var\(--text-1\) (\d+)%, var\(--reading-surface, var\(--bg-card\)\)\)$/.exec(reading.rule('.reading-markdown')['--quiet-ground']);
  const workbench = '.workspace-layout';
  const tokens = { ...themes.rule(':root'), ...themes.rule(workbench) }, colour = name => rgb(hex(`var(${name})`, tokens));
  for (const surface of ['--bg-card', '--soft', '--bg-hover']) {
    const under = colour(surface), ground = under.map((c, i) => c * (1 - share / 100) + colour('--text-1')[i] * share / 100);
    assert.ok(ratio(ground, under) > 1.04, `shows on ${surface}`);
    for (const ink of ['--text-1', '--text-2', '--accent-text']) assert.ok(ratio(colour(ink), ground) >= 4.5, `${ink} on ${surface}: ${ratio(colour(ink), ground).toFixed(2)}:1`);
  }
});

test('the type stacks put each system\'s Latin face before its Chinese one, and a reply spaces Chinese from Latin written against it', () => {
  const root = readCss('src/shared/styles/typography.css').rule(':root');
  assert.match(root['--font-ui'], /^'Segoe UI Variable Text'.*-apple-system.*'Microsoft YaHei UI'.*'PingFang SC'.*'Noto Sans'.*'Noto Sans CJK SC'.*sans-serif$/s);
  assert.match(root['--font-mono'], /^'Cascadia Code'.*Menlo.*'Microsoft YaHei UI'.*'Noto Sans Mono CJK SC'.*monospace$/s);
  assertRule(readCss('src/features/reading/reading.css'), '.reading-markdown', { 'text-autospace': 'normal' });
});

// ---- the real layout, drawn by headless Chromium -----------------------------------------------------------------------------------------
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 60000 * timeoutScale };

test('drawn: a reply keeps its gaps at every width, is 14px in a focused project, and in a narrow card starts under the avatar', browserTest, async t => {
  const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
  const reply = readingMarked.parse('## 结论\n\n可以发布。\n\n- 一\n- 二\n  - 三\n\n| 项 | 值 |\n| --- | --- |\n| 一 | 二 |\n\n> [!TIP]\n> 内容\n\n完。\n\n### 小节\n\n> 引用');
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const inside = (names, body) => names.reduceRight((held, name) => `<div class="${name}">${held}</div>`, body);
  const step = `<div class="reading-step is-agent is-claude"><span class="reading-node"></span>${inside(['reading-step-body', 'reading-turn', 'reading-assistant', 'reading-markdown'], reply)}</div>`;
  await page.setContent(`<!doctype html><html data-motion="off"><head><meta charset="utf-8"></head><body>
    ${inside(['app-shell', 'project-panel', 'reading-view', 'reading-scroll-area', 'reading-scroll', 'reading-content conversation-feed'], step)}</body></html>`);
  for (const sheet of ['features/reading/reading-marks.css', 'features/reading/reading.css', 'features/reading/reading-flow.css', 'shared/styles/themes.css', 'shared/styles/styles.css',
    'features/workspace/workspace.css', 'shared/styles/typography.css']) await page.addStyleTag({ path: path.join(__dirname, '../src', sheet) });
  const draw = (width, focus) => page.evaluate(([width, focus]) => {
    document.querySelector('.app-shell').classList.toggle('focus-mode', focus); document.querySelector('.project-panel').style.cssText = `width:${width}px;height:900px`;
    const box = node => node.getBoundingClientRect(), words = document.querySelector('.reading-markdown'), gap = (above, below) => Math.round(box(below).top - box(above).bottom);
    const items = document.querySelectorAll('.reading-markdown > ul > li'), nested = items[1].querySelector('li');
    return { size: getComputedStyle(words).fontSize, edge: Math.round(box(words).left - box(document.querySelector('.reading-node')).left),
      gaps: [...words.children].slice(1).map((node, at) => gap(words.children[at], node)), items: gap(items[0], items[1]), dot: getComputedStyle(nested, '::before').width };
  }, [width, focus]);
  const laid = { gaps: [8, 12, 12, 12, 12, 16, 12], items: 4, dot: '4px' };
  assert.deepEqual(await draw(440, false), { size: '13px', edge: 0, ...laid });
  assert.deepEqual(await draw(620, false), { size: '13px', edge: 48, ...laid });
  assert.deepEqual(await draw(1240, true), { size: '14px', edge: 48, ...laid });
});
