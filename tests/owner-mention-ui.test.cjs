const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// The window's side of "@主人": a paragraph an agent opens with @主人 (or @Owner) is marked in the conversation, by main's own rule
// (electron/features/agents/owner-mention.mjs), and a message main is still waiting on shows 需要你决定 on the card, its header and its pane,
// which goes to that message. History keeps the marks but never the waiting state; nothing here lights the completion glow.

const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
before(() => {
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: {
    documentElement: { dataset: {}, lang: '' }, getElementById: () => null,
    createElement: () => ({ innerHTML: '', querySelectorAll: () => [] }),
  } });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: {} } });
});
after(() => {
  if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument); else delete globalThis.document;
  if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else delete globalThis.window;
});

const owner = () => require('../src/shared/owner-mention.ts');
const relative = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
// The Markdown renderer itself, with marked and the sanitizer stood in by plain text, so what reaches the page is the source it was given.
const markdownStands = {
  '@phosphor-icons/react': icons, dompurify: { __esModule: true, default: () => ({ sanitize: html => html, isSupported: true }) },
  './markdown-escape': { readingMarked: { parse: text => text } }, './useLongMarkdown': { QUICK: 1e6, useLongMarkdown: () => undefined },
  './markdown-math-sanitize.ts': { allowReadingMath() {}, mathDisplayClass: 'math-display', mathSourceAttribute: 'data-math', readingMathAttributes: [] },
  './reading-paths': { markReadingPaths() {} }, './PathText': { PathText: ({ text }) => text },
};

const MESSAGE = ['先说进展：接口已经写好。', '', '@主人 默认超时用 30 秒还是 60 秒？', '建议 30 秒。', '', '```', '@主人 这一行在代码里', '```', '',
  '> @主人 这一行是引用', '', '句中提到 @主人 不算。'].join('\n');

test('only a paragraph that opens with @主人 or @Owner at a line start calls the owner: not in code, a quote or mid-sentence', () => {
  const { ownerAskParts } = owner();
  const parts = ownerAskParts(MESSAGE);
  assert.deepEqual(parts.filter(part => part.token).map(part => [part.token, part.text]), [['@主人', '默认超时用 30 秒还是 60 秒？\n建议 30 秒。']]);
  const plain = parts.filter(part => !part.token).map(part => part.text).join('\n');
  for (const kept of ['先说进展', '这一行在代码里', '这一行是引用', '句中提到 @主人 不算']) assert.ok(plain.includes(kept), kept);
  assert.equal(parts.map(part => part.text).join('').replace(/\s/g, '').length, MESSAGE.replace(/@主人 默/, '默').replace(/\s/g, '').length, 'every word of the message is still shown');
  const english = ownerAskParts('Done.\n\n@Owner: ship on Friday or Monday?\n\n@Owner also pick a name.');
  assert.deepEqual(english.filter(part => part.token).map(part => [part.token, part.text]), [['@Owner', 'ship on Friday or Monday?'], ['@Owner', 'also pick a name.']]);
  assert.deepEqual(ownerAskParts('Nothing for you here.'), [{ text: 'Nothing for you here.', token: null }]);
});

test('which line calls the owner is main’s rule alone: the window asks it and keeps no copy of its own', () => {
  const asked = [];
  // A stand-in rule that recognises only "!!" lines: the window must follow it, not its own idea of an @.
  const rule = { detectOwnerMention: text => { asked.push(text); const line = text.split('\n').find(row => row.startsWith('!!')); return line ? { matched: true, token: '!!', excerpt: line } : null; } };
  const { ownerAskParts } = rendererLoader({ './owner-mention.mjs': rule }, relative)('src/shared/owner-mention.ts');
  assert.deepEqual(ownerAskParts('intro\n\n!! pick one\n\n@主人 not by this rule').map(part => [part.token, part.text]),
    [[null, 'intro\n'], ['!!', 'pick one'], [null, '\n@主人 not by this rule']]);
  assert.ok(asked.length > 1, 'the rule was asked');
});

// Vite dev serves the renderer's imports as browser ES modules: a CommonJS rule (module.exports, require) would not load in the window.
test('the shared owner-mention rule imported by the renderer is native ESM (.mjs) so Vite dev loads it directly', async () => {
  const ruleFile = path.resolve(__dirname, '../electron/features/agents/owner-mention.mjs');
  // Loaded as an ES module, where module and require do not exist: a CommonJS export or require would fail here.
  const esm = await import(require('node:url').pathToFileURL(ruleFile).href);
  assert.deepEqual(esm.OWNER_MENTIONS, { zh: '@主人', en: '@Owner' });
  assert.equal(esm.detectOwnerMention('@主人 请确认').token, '@主人');
  assert.equal(esm.detectOwnerMention('```\n@Owner\n```'), null);
  // The renderer's module, run with every runtime import recorded: it reaches main's rule as that .mjs file and nothing CommonJS.
  const file = path.resolve(__dirname, '../src/shared/owner-mention.ts'), asked = [];
  const mod = new Module(file, module);
  mod.filename = file; mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod.require = name => { asked.push(path.resolve(path.dirname(file), name)); return name.endsWith('.mjs') ? esm : {}; };
  mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, file);
  assert.deepEqual(asked, [ruleFile], 'the window loads the rule from the .mjs file alone');
  assert.deepEqual(mod.exports.ownerAskParts('@主人 请确认').map(part => [part.token, part.text]), [['@主人', '请确认']], 'and runs it');
});

test('a message main marked shows its @主人 paragraph set apart with the @ mark members have; the rest of the message and unmarked messages read as before', () => {
  const load = rendererLoader(markdownStands, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { Markdown } = load('src/features/reading/Markdown.tsx');
  const marked = renderToStaticMarkup(React.createElement(Markdown, { text: MESSAGE, ownerAsk: true }));
  assert.equal((marked.match(/class="reading-owner-ask"/g) || []).length, 1);
  assert.match(marked, /<div class="reading-owner-ask"><span class="reading-room-mark">@主人<\/span><div class="reading-markdown">默认超时用 30 秒还是 60 秒？/);
  assert.match(marked, /<\/div><\/div><div class="reading-markdown">[^]*这一行在代码里[^]*句中提到 @主人 不算。/, 'code, quotes and a mention mid-sentence stay plain, after it');
  for (const props of [{ text: MESSAGE }, { text: MESSAGE, ownerAsk: false }]) {
    const plain = renderToStaticMarkup(React.createElement(Markdown, props));
    assert.doesNotMatch(plain, /reading-owner-ask|reading-room-mark/, 'a message main did not mark is drawn as before');
    assert.equal((plain.match(/class="reading-markdown"/g) || []).length, 1);
  }
  // The warning colour of the other waiting states, from the theme tokens, so both themes draw it.
  assertRule(readCss('src/features/reading/owner-ask.css'), '.reading-owner-ask', {
    'border-radius': 'var(--radius-control)', background: 'rgb(from var(--warning) r g b / .1)', 'box-shadow': 'inset 3px 0 0 var(--warning)' });
  assertRule(readCss('src/features/reading/room-mentions.css'), '.reading-room-mark', { color: 'var(--accent-text)', 'font-weight': 'var(--fw-regular)' },
    'the owner’s @ of members is the one blue of mentions');
});

test('the terminal conversation, the native session and the room all carry main’s mark to the paragraph', () => {
  const seen = [];
  const load = rendererLoader({ '@phosphor-icons/react': icons, './Markdown': { Markdown: props => { seen.push(props); return null; } },
    './useSeatNames.ts': { useSeatNames: () => new Map(), useTeam: () => ({ names: new Map(), conductor: false, lead: null }) },
    './useNow': { useNow: () => 0 } }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { AssistantReply } = load('src/features/reading/ConversationFeed.tsx');
  const reply = entry => { seen.length = 0; renderToStaticMarkup(React.createElement(AssistantReply, { entry, agent: 'claude', who: '总指挥', projectId: 'p', onError() {} })); return seen[0]; };
  assert.equal(reply({ id: 'a', at: 1, role: 'assistant', text: '@主人 选哪个？', mentionsOwner: true }).ownerAsk, true, 'a terminal reply main marked');
  assert.equal(reply({ id: 'b', at: 1, role: 'assistant', text: '@主人 选哪个？' }).ownerAsk, false, 'no mark, no highlight');

  const { applyEvents, emptyModel } = load('src/features/native-session/native-model.ts');
  const { nativeEntries } = load('src/features/native-session/native-entries.ts');
  let n = 0;
  const ev = (type, payload, extra = {}) => ({ schemaVersion: 1, eventId: `e${++n}`, sequence: n, connectionEpoch: 'ep', provider: 'codex', transport: 'codex-app-server', projectId: 'p',
    terminalId: 't', runtimeSessionId: 'rs', providerSessionId: null, runId: null, turnId: 'turn', itemId: null, receivedAtMs: n, occurredAtMs: n, replay: false, ...extra, type, payload });
  const model = applyEvents(emptyModel(), [
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '@Owner pick one', mentionsOwner: true } }, { itemId: 'm1' }),
    ev('item.upsert', { kind: 'plan', status: 'completed', content: { text: '@主人 计划要你点头', steps: [], mentionsOwner: true } }, { itemId: 'p1' }),
    ev('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'no ask' } }, { itemId: 'm2' }),
  ]).model;
  assert.deepEqual(nativeEntries(model).map(entry => [entry.id, entry.mentionsOwner === true]), [['m1', true], ['p1', true], ['m2', false]]);

  const rooms = load('src/features/room/room-entries.ts');
  const lead = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: null, modelVerified: false, runId: null };
  const record = (id, speaker, text, extra = {}) => ({ id, roomId: 'r', segmentId: 's', turnId: null, at: 1, speaker, provenance: 'transcript', blocks: [{ kind: 'text', text }], ...extra });
  assert.equal(rooms.historyEntry(record('h1', lead, '@主人 选哪个？', { mentionsOwner: true })).mentionsOwner, true, 'an earlier conversation keeps the mark');
  assert.equal(rooms.historyEntry(record('h2', { kind: 'owner' }, '@主人 我自己写的', { mentionsOwner: true })).mentionsOwner, undefined, 'the owner’s own words never call the owner');

  const live = load('src/features/room/room-live.ts');
  const role = { kind: 'agent', role: 'role', seatId: 'backend', seatName: '后端', agent: 'codex', model: null, modelVerified: false, runId: 'run1' };
  const handback = { id: 'handback:run1', roomId: 'r', segmentId: 's', turnId: null, at: 5, speaker: role, provenance: 'runtime_event', mentionsOwner: true,
    blocks: [{ kind: 'handback', runId: 'run1', summary: '做完了。\n\n@主人 超时选 30 秒还是 60 秒？', changedFiles: 1, checks: { passed: 1, failed: 0 }, needsDecision: 0 }] };
  const talk = { id: 'talk:a1', roomId: 'r', segmentId: 's', turnId: null, at: 6, speaker: role, provenance: 'runtime_event', mentionsOwner: true,
    blocks: [{ kind: 'role-talk', askId: 'a1', from: role, to: { ...role, seatId: 'frontend', runId: 'run2' }, question: '@主人 要不要加重试？', answer: '先不加。', answeredAt: 7 }] };
  const said = record('reply:x:run1', role, '@主人 已按你说的改。', { mentionsOwner: true });
  const items = live.liveItems([handback, talk, said]);
  // The roles' talk is private to their member windows: only its question that calls the owner is said, as the asking role's own message.
  const run = items.find(item => item.kind === 'run'), says = items.filter(item => item.kind === 'say');
  const asked = says.find(item => item.key === 'talk:a1:question'), say = says.find(item => item.key === 'reply:x:run1');
  assert.deepEqual(says.map(item => item.key).sort(), ['reply:x:run1', 'talk:a1:question'], 'the answer that does not call the owner stays out of the room');
  assert.deepEqual([asked.speaker.seatId, asked.text], ['backend', '@主人 要不要加重试？']);
  assert.deepEqual([run.handback.mentionsOwner, asked.mentionsOwner, say.mentionsOwner], [true, true, true]);
  const { RoomLiveItem } = load('src/features/room/RoomLive.tsx');
  for (const item of [run, asked, say]) {
    seen.length = 0;
    renderToStaticMarkup(React.createElement(RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));
    assert.ok(seen.some(props => props.ownerAsk === true && /@主人/.test(props.text)), `${item.key}: its @主人 paragraph is marked`);
  }
  assert.deepEqual(live.liveItems([{ ...talk, mentionsOwner: undefined }]), [], 'talk main did not mark as calling the owner is not said in the room');
});

test('where the message waiting on the owner is drawn: a reading or native entry by its id, a role’s handback or words by its run', () => {
  const { decisionAnchors, decisionTerminal } = owner();
  assert.deepEqual(decisionAnchors({ id: 'terminal:pty-1:a-live', at: 1, excerpt: '' }), ['[data-reading-entry="a-live"]']);
  assert.deepEqual(decisionAnchors({ id: 'native:rs1:item:7', at: 1, excerpt: '' }), ['[data-reading-entry="item:7"]']);
  assert.deepEqual(decisionAnchors({ id: 'role:handback:run1', at: 1, excerpt: '' }), ['[data-room-entry="run:run1"]']);
  assert.deepEqual(decisionAnchors({ id: 'role:message:m1', at: 1, excerpt: '', speaker: { kind: 'agent', role: 'role', runId: 'run2' } }),
    ['[data-room-entry="talk:m1"]', '[data-room-entry="run:run2"]']);
  const waiting = { id: 'native:rs1:m1', at: 2, excerpt: '@主人 选哪个？' };
  const project = { id: 'p', awaitingDecision: waiting, terminals: [{ id: 't1', awaitingDecision: null }, { id: 't2', awaitingDecision: waiting }] };
  assert.equal(decisionTerminal(project).id, 't2');
  assert.equal(decisionTerminal({ ...project, awaitingDecision: null }), undefined);
});

test('a click on 需要你决定 scrolls that message of that project into view and lights it a moment; a pane still opening is looked in again', async t => {
  const { revealDecision } = owner();
  const lit = [], scrolled = [], asked = [];
  const message = { scrollIntoView: options => scrolled.push(options), classList: { add: name => lit.push(['add', name]), remove: name => lit.push(['remove', name]) } };
  let drawn = false;
  const panel = { querySelector: selector => { asked.push(selector); return drawn && selector === '[data-room-entry="run:run1"]' ? message : null; } };
  const previous = globalThis.document;
  globalThis.document = { ...previous, querySelector: selector => selector === '[data-project-id="p"]' ? panel : null };
  t.after(() => { globalThis.document = previous; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  revealDecision('p', { id: 'role:handback:run1', at: 1, excerpt: '' });
  assert.deepEqual([scrolled, lit], [[], []], 'the expanding project has not drawn its pane yet');
  drawn = true;
  t.mock.timers.tick(50);
  assert.deepEqual(scrolled, [{ block: 'center', behavior: 'smooth' }], 'the next look finds the drawn message');
  assert.deepEqual(lit, [['add', 'is-flash']]);
  t.mock.timers.tick(1199);
  assert.deepEqual(lit, [['add', 'is-flash']], 'still lit just before the moment ends');
  t.mock.timers.tick(1);
  assert.deepEqual(lit, [['add', 'is-flash'], ['remove', 'is-flash']]);
  revealDecision('elsewhere', { id: 'role:handback:run1', at: 1, excerpt: '' }, 0);
  assert.equal(scrolled.length, 1, 'another project’s message is never touched');
});

function loadPanel(overrides = {}) {
  const filename = path.join(__dirname, '../src/features/workspace/ProjectPanel.tsx');
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  const stands = {
    'active-terminal': { useActiveTerminal: () => null, setActiveTerminal: (...args) => overrides.calls?.push(['active', ...args]) },
    ProjectTerminals: { ProjectTerminals: () => null }, 'native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeTells: () => false }, ActivityPane: { ActivityPane: () => null },
    SubagentChip: { SubagentChip: () => null }, BackgroundBadge: { BackgroundBadge: () => null }, ProjectImageDialog: { ProjectImageDialog: () => null },
    IconButton: { IconButton: () => null }, shortcuts: { shortcut: () => '' }, i18n: { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]) },
    time: { relativeTime: () => '' }, 'voice-input': { useVoice: () => ({ recording: null }), toggleDictation() {} },
    'owner-mention.ts': { decisionTerminal: project => project.terminals.find(item => item.awaitingDecision?.id === project.awaitingDecision?.id),
      revealDecision: (...args) => overrides.calls?.push(['reveal', ...args]) },
    react: { ...React, useState: initial => [initial, () => {}], useRef: current => ({ current }), useEffect() {} },
  };
  mod.require = name => {
    const key = name.startsWith('.') ? path.basename(name) : name;
    if (Object.hasOwn(stands, key)) return stands[key];
    if (name.endsWith('.css')) return {};
    if (key === '@phosphor-icons/react') return icons;
    return original(name);
  };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText, filename);
  return mod.exports.ProjectPanel;
}

test('a project waiting on the owner says 需要你决定 on its card and header; a click goes to the message, and no completion glow or unread mark comes of it', () => {
  const calls = [];
  const ProjectPanel = loadPanel({ calls });
  const waiting = { id: 'terminal:pty-1:a-live', at: 5, excerpt: '@主人 超时选 30 秒还是 60 秒？' };
  const terminal = (id, extra = {}) => ({ id, title: id, sessionId: `s-${id}`, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete', awaitingDecision: null, prompts: [], ...extra });
  const project = (extra = {}) => ({ id: 'p', name: 'Agentrix', path: '/p', kind: 'local', branch: '', unread: 0, status: 'codex', cliActive: true, agent: 'claude', codexActivity: 'complete',
    lastCompletedAt: null, error: null, awaitingDecision: waiting, terminals: [terminal('t1'), terminal('t2', { awaitingDecision: waiting })], ...extra });
  const focused = [];
  const props = extra => ({ index: 0, hidden: false, fontSize: 14, now: 10, activityOpen: true, onFocus: id => focused.push(id), onAction: async () => undefined, onError() {}, onOpenLink() {}, onRevealProject() {}, ...extra });
  for (const isFocused of [false, true]) {
    calls.length = 0; focused.length = 0;
    const tree = ProjectPanel(props({ project: project(), focused: isFocused }));
    const nodes = elements(tree), card = nodes.find(node => node.type === 'article');
    const badge = nodes.find(node => typeof node.props?.className === 'string' && node.props.className.includes('status-badge') && node.props.className.includes('is-decide'));
    assert.ok(badge, 'the state tag says it in the warning colour');
    assert.equal(badge.type, 'button', 'and is the way to the message');
    assert.match(renderToStaticMarkup(badge), /需要你决定/);
    assert.equal(badge.props.title, waiting.excerpt);
    assert.doesNotMatch(card.props.className, /has-unread|attention-active|round-complete/, 'waiting on the owner is no finished round: no white glow');
    badge.props.onClick({ stopPropagation() {} });
    assert.deepEqual(focused, isFocused ? [] : ['p'], 'a small card expands only from this explicit action');
    assert.deepEqual(calls, [['active', 'p', 't2'], ['reveal', 'p', waiting]]);
  }
  const quiet = elements(ProjectPanel(props({ project: project({ awaitingDecision: null, terminals: [terminal('t1')] }), focused: false })));
  assert.ok(!quiet.some(node => typeof node.props?.className === 'string' && /is-decide/.test(node.props.className)), 'once the owner answers, main clears it and so does the card');
  const css = readCss('src/features/workspace/workspace.css');
  assertRule(css, '.status-badge.is-decide', { color: 'var(--warning)' });
});

test('the pane says 需要你决定 where its waiting states are, and only while main still waits: the reading view, the native session, and never history', t => {
  const calls = [];
  const load = rendererLoader({ '@phosphor-icons/react': icons, './owner-mention.ts': { revealDecision: (...args) => calls.push(args) } }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { OwnerDecisionLine } = load('src/features/reading/ResultCard.tsx');
  const waiting = { id: 'native:rs1:m1', at: 2, excerpt: '@主人 选哪个？' };
  assert.equal(renderToStaticMarkup(React.createElement(OwnerDecisionLine, { projectId: 'p', decision: null })), '', 'reopened history: no waiting state');
  const tree = OwnerDecisionLine({ projectId: 'p', decision: waiting });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /^<div class="reading-status is-waiting reading-decision" role="status"><button type="button"[^>]*>需要你决定<\/button><\/div>$/);
  elements(tree).find(node => node.type === 'button').props.onClick();
  assert.deepEqual(calls, [['p', waiting]]);
  // A native session's pane is given its terminal's wait (the reading view's is tests/reading-ui.test.cjs's).
  const given = [];
  const grid = rendererLoader({ '@phosphor-icons/react': icons, './i18n': { t: text => text },
    './native-store.ts': { useNativeEntries: () => new Map([['t1', {}]]), useNativeValue: select => select(new Map([['t1', {}]])), nativeShown: () => true, ensureNativeSession() {} },
    './NativeSessionView': { NativeSessionView: props => { given.push(props.decision); return null; } }, './NativePathNote': { NativePathNote: () => null },
    './reading-mode': { useRawTerminals: () => [], syncReading() {}, readingShown: () => false }, './ReadingView': { ReadingView: () => null },
    './TerminalPane': { TerminalPane: () => null }, './LeadStart': { LeadStart: () => null }, './BackgroundPane': { BackgroundPane: () => null },
    './subagent-splits.ts': { closeSplit() {}, isBackgroundCall: () => false, splitsOf: () => [], useSplits: () => [] }, './useProjectReorder': { TERMINAL_SPLITS: 'splits', useReorder: () => ({}) },
    './draft-handoff.ts': { useHandoff: () => ({}) }, './folder-trust.ts': { FolderTrust: () => null }, './NativeToast': { NativeToast: () => null },
    './active-terminal': { useActiveTerminal: () => null, setActiveTerminal() {} }, './VoiceButton': { VoiceButton: () => null }, './lead-sync': { LeadSync: () => null } }, relative);
  const { ProjectTerminals } = grid('src/features/terminal/ProjectTerminals.tsx');
  const native = { id: 't1', title: 't1', sessionId: null, status: 'codex', cliActive: true, agent: 'codex', nativeMode: 'codex-native', prompts: [], awaitingDecision: waiting };
  renderToStaticMarkup(React.createElement(ProjectTerminals, { project: { id: 'p', name: 'P', kind: 'local', path: '/p', terminals: [native] }, activeId: 't1', fontSize: 14, setActiveId() {}, onExpand() {}, focused: true, onError() {}, onOpenLink() {} }));
  assert.deepEqual(given, [waiting]);
  t.diagnostic('the waiting state comes only from main’s awaitingDecision, which a history load never sets (tests/owner-mention.test.cjs)');
});
