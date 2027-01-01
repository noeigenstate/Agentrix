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
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

// The window's side of "@主人": a paragraph an agent opens with @主人 (or @Owner) is marked in the conversation, by main's own rule
// (electron/features/agents/owner-mention.mjs), and a message main is still waiting on shows 待回答 on the card, its header and its pane:
// the card's badge goes to its question card, the pane's line to that message. History keeps the marks but never the waiting state; nothing here lights the completion glow.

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
  './reading-paths': { FILE_POSITION: /^$/, markReadingPaths() {} }, './PathText': { PathText: ({ text }) => text },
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
  assert.deepEqual(asked, [ruleFile, path.resolve(path.dirname(file), 'message-jump.ts')], 'the window loads the rule from the .mjs file, beside only its own way to a message');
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
  // The warning colour of the other waiting states, from the theme tokens.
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

test('a click on the pane’s 待回答 scrolls that message of that project into view and lights it a moment; a pane still opening is looked in again', async t => {
  const { revealDecision } = owner();
  const lit = [], scrolled = [], asked = [];
  const message = { dispatchEvent() {}, scrollIntoView: options => scrolled.push(options), classList: { add: name => lit.push(['add', name]), remove: name => lit.push(['remove', name]) } };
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
  globalThis.document = { ...globalThis.document, documentElement: { dataset: { motion: 'off' }, lang: '' } };
  revealDecision('p', { id: 'role:handback:run1', at: 1, excerpt: '' });
  assert.deepEqual(scrolled.at(-1), { block: 'center', behavior: 'instant' }, 'with motion reduced the message is placed at once');
});

function loadPanel(overrides = {}) {
  const filename = path.join(__dirname, '../src/features/workspace/ProjectPanel.tsx');
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const original = mod.require.bind(mod);
  const stands = {
    'active-terminal': { useActiveTerminal: () => null, setActiveTerminal: (...args) => overrides.calls?.push(['active', ...args]) },
    ProjectTerminals: { ProjectTerminals: () => null }, 'native-store.ts': { useNativeEntries: () => new Map(), useNativeValue: select => select(new Map()), useNativeEntry: () => undefined, nativeTells: () => false }, ActivityPane: { ActivityPane: () => null },
    SubagentChip: { SubagentChip: () => null }, ProjectImageDialog: { ProjectImageDialog: () => null },
    IconButton: { IconButton: () => null }, shortcuts: { shortcut: () => '' }, i18n: { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]) },
    time: { relativeTime: () => '' }, 'voice-input': { useVoice: () => ({ recording: null }), toggleDictation() {} },
    'owner-mention.ts': { decisionTerminal: project => project.terminals.find(item => item.awaitingDecision?.id === project.awaitingDecision?.id),
      revealDecision: (...args) => overrides.calls?.push(['reveal', ...args]) },
    'question-list.ts': { askQuestion: (...args) => overrides.calls?.push(['ask', ...args]) },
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

test('a project waiting on the owner says 待回答 on its card and header; a click goes to its question card, and no completion glow or unread mark comes of it', async () => {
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
    assert.equal(badge.type, 'button', 'and is the way to the question');
    assert.match(renderToStaticMarkup(badge), /待回答/);
    assert.equal(badge.props.title, waiting.excerpt);
    assert.doesNotMatch(card.props.className, /has-unread|attention-active|round-complete/, 'waiting on the owner is no finished round: no white glow');
    badge.props.onClick({ stopPropagation() {} });
    assert.deepEqual(focused, isFocused ? [] : ['p'], 'a small card expands only from this explicit action');
    for (let turn = 0; turn < 9; turn++) await null;
    const pane = ['active', 'p', 't2'], ask = ['ask', 'p'];
    assert.deepEqual(calls, isFocused ? [ask, pane] : [pane, ask], 'the pane that asks is in use, and the question is asked once, after a small card opened');
  }
  const quiet = elements(ProjectPanel(props({ project: project({ awaitingDecision: null, terminals: [terminal('t1')] }), focused: false })));
  assert.ok(!quiet.some(node => typeof node.props?.className === 'string' && /is-decide/.test(node.props.className)), 'once the owner answers, main clears it and so does the card');
  const css = readCss('src/features/workspace/workspace.css');
  assertRule(css, '.status-badge.is-decide', { color: 'var(--warning)' });
});

test('the pane says 待回答 where its waiting states are, and only while main still waits: the reading view, the native session, and never history', t => {
  const calls = [];
  const load = rendererLoader({ '@phosphor-icons/react': icons, './owner-mention.ts': { revealDecision: (...args) => calls.push(args) } }, relative);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { OwnerDecisionLine } = load('src/features/reading/ResultCard.tsx');
  const waiting = { id: 'native:rs1:m1', at: 2, excerpt: '@主人 选哪个？' };
  assert.equal(renderToStaticMarkup(React.createElement(OwnerDecisionLine, { projectId: 'p', decision: null })), '', 'reopened history: no waiting state');
  const tree = OwnerDecisionLine({ projectId: 'p', decision: waiting });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /^<div class="reading-status is-waiting reading-decision" role="status"><button type="button"[^>]*>待回答<\/button><span>选哪个？<\/span><\/div>$/, 'it says what is asked');
  const wordless = renderToStaticMarkup(OwnerDecisionLine({ projectId: 'p', decision: { ...waiting, excerpt: '@主人' } }));
  assert.match(wordless, />待回答<\/button><\/div>$/, 'a call without words adds none');
  elements(tree).find(node => node.type === 'button').props.onClick();
  assert.deepEqual(calls, [['p', waiting]]);
  // A native session's pane is given its terminal's wait (the reading view's is tests/reading-ui.test.cjs's).
  const given = [];
  const grid = rendererLoader({ '@phosphor-icons/react': icons, './i18n': { t: text => text },
    './native-store.ts': { useNativeEntries: () => new Map([['t1', {}]]), useNativeValue: select => select(new Map([['t1', {}]])), nativeShown: () => true, ensureNativeSession() {} },
    './NativeSessionView': { NativeSessionView: props => { given.push([props.decision, props.roleAwaiting]); return null; } }, './NativePathNote': { NativePathNote: () => null },
    './TerminalPane': { TerminalPane: () => null }, './LeadStart': { LeadStart: () => null },
    './useProjectReorder': { TERMINAL_SPLITS: 'splits', useReorder: () => ({}) },
    './draft-handoff.ts': { useHandoff: () => ({}) }, './NativeToast': { NativeToast: () => null },
    './active-terminal': { useActiveTerminal: () => null, setActiveTerminal() {} }, './VoiceButton': { VoiceButton: () => null } }, relative);
  const { ProjectTerminals } = grid('src/features/terminal/ProjectTerminals.tsx');
  const native = { id: 't1', title: 't1', sessionId: null, status: 'codex', cliActive: true, agent: 'codex', nativeMode: 'codex-native', prompts: [], awaitingDecision: waiting };
  const role = patch => ({ ...native, awaitingDecision: null, agentUsage: { calls: [{ items: [{ id: 'r1', state: 'running' }, { id: 'r2', state: 'running', ...patch }] }] } });
  const draw = terminal => renderToStaticMarkup(React.createElement(ProjectTerminals, {
    project: { id: 'p', name: 'P', kind: 'local', path: '/p', terminals: [terminal] }, activeId: 't1', fontSize: 14, setActiveId() {}, onExpand() {}, focused: true, onError() {}, onOpenLink() {} }));
  for (const terminal of [native, role({ awaiting: true }), role({})]) draw(terminal);
  assert.deepEqual(given, [[waiting, false], [null, true], [null, false]], 'and whether one of its roles waits for the owner');
  t.diagnostic('the waiting state comes only from main’s awaitingDecision, which a history load never sets (tests/owner-mention.test.cjs)');
});

// ---- the owner's own @ list, in a real browser: the app's hook, list and style sheets in stand-in cards, low and tall ----
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 120000 * timeoutScale };
const ENTRY = `
import { createElement as h, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MentionPalette, MentionTargets } from '/src/features/reading/MentionPalette.tsx';
import { UserImages } from '/src/features/reading/PendingPromptEntries.tsx';
import { QuoteChip } from '/src/features/reading/ReadingQuote.tsx';
import { useMentions } from '/src/features/reading/useMentions.ts';
const members = Array.from({ length: 7 }, (_, at) => ({ seat: 's' + at, name: 'member-' + at, model: null, agent: 'codex', running: [], lastRunId: null, billing: 'codex' }));
const files = Array.from({ length: 9 }, (_, at) => ({ path: 'file-' + at, kind: 'file' })), none = [];
window.agentrix = { room: { members: async id => ({ ok: true, value: id.startsWith('team') ? members : [] }), send() {} }, findFiles: async () => ({ ok: true, value: files }) };
const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="40"/>');
const quoted = { id: 'q', who: 'q', excerpt: 'quoted' };
function Card({ id, height, width = 450, pictured, quote, sendTo = 0 }) {
  const [draft, edit] = useState(''), input = useRef(null);
  const mentions = useMentions({ projectId: id, terminalId: id, draft, input, disabled: false, edit, onError() {}, targets: none, onTargets() {}, holdTargets: () => () => {} });
  return h('div', { className: 'project-slot', style: { width, height } },
    h('section', { id, className: 'project-panel' }, h('header', { className: 'panel-header' }), h('div', { className: 'panel-terminal-area' },
    h('div', { className: 'terminal-split-body', 'data-reading': 'true', style: { height: '100%' } },
      h('div', { className: 'reading-view' + (mentions.open ? ' is-listing' : '') },
      h('div', { className: 'reading-scroll-area' }, h('div', { className: 'reading-scroll' })),
      pictured && h('div', { className: 'reading-attachments' }, h(UserImages, { images: [picture], onRemove() {} })),
      quote && h(QuoteChip, { quote: quoted, onRemove() {} }),
      h('div', { className: 'reading-composer' }, h(MentionPalette, { mentions }),
        sendTo > 0 && h(MentionTargets, { targets: members.slice(0, sendTo), onRemove() {} }),
        h('textarea', { ref: input, rows: 1, value: draft, onChange: event => edit(event.target.value), onKeyDown: mentions.keys, onSelect: mentions.trackCaret })))))));
}
createRoot(document.getElementById('root')).render(window.cards.map(card => h(Card, { key: card.id, ...card })));`;

async function cardsPage(t, cards, viewport = { width: 960, height: 920 }) {
  const { build } = await import('vite');
  const { output } = await build({ root: path.join(__dirname, '..'), configFile: false, logLevel: 'silent', publicDir: false,
    plugins: [{ name: 'cards-entry', resolveId: id => id === 'cards-entry' ? '\0cards-entry.js' : null, load: id => id === '\0cards-entry.js' ? ENTRY : null }],
    build: { write: false, minify: false, rollupOptions: { input: 'cards-entry', output: { format: 'iife', codeSplitting: false } } } });
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  await page.setContent('<!doctype html><html lang="zh" data-motion="off"><body><div id="root" style="display:flex;flex-wrap:wrap;gap:12px"></div></body></html>');
  for (const sheet of ['shared/styles/themes', 'shared/styles/styles', 'features/workspace/workspace', 'features/reading/reading-flow', 'features/reading/reading', 'features/reading/room-mentions',
    'features/reading/reading-quote', 'features/reading/pending-prompts', 'features/reading/reading-motion',
    'shared/styles/workbench', 'shared/styles/typography']) await page.addStyleTag({ path: path.join(__dirname, '../src', `${sheet}.css`) });
  await page.evaluate(shown => { window.cards = shown; }, cards);
  await page.addScriptTag({ content: output.find(item => item.type === 'chunk').code });
  return page;
}

test('drawn: in a low card the @ list keeps inside the room over the message box and scrolls to the row in hand; in a tall one it looks as before', browserTest, async t => {
  const page = await cardsPage(t, [['team-low', 270], ['files-low', 270], ['team-tall', 600], ['files-tall', 600]].map(([id, height]) => ({ id, height })));
  const look = id => page.evaluate(card => {
    const at = name => document.querySelector(`#${card} ${name}`), box = name => at(name).getBoundingClientRect();
    const pane = box('.terminal-split-body'), list = box('.reading-commands'), composer = box('.reading-composer'), row = box('[aria-selected="true"]');
    const seen = y => document.elementFromPoint((row.left + row.right) / 2, y)?.closest('[role="option"]') === at('[aria-selected="true"]');
    return { row: at('[aria-selected="true"]').textContent, whole: seen(row.top + 1) && seen(row.bottom - 1), inside: list.top >= pane.top, height: list.height,
      edges: [list.left - composer.left, composer.right - list.right, composer.top - list.bottom] };
  }, id);
  for (const [id, draft, name, count, height] of [['team-low', '@', 'member', 7], ['files-low', '@', 'file', 9], ['files-low', 'one\ntwo\n@', 'file', 9],
    ['team-tall', '@', 'member', 7, 234], ['files-tall', '@', 'file', 9, 266]]) {
    const where = `${id} ${JSON.stringify(draft)}`;
    await page.locator(`#${id} textarea`).fill(draft);
    await page.locator(`#${id} [role="option"]`).nth(count - 1).waitFor();
    // Down through every row and round to the first, then up round to the last.
    for (const [key, row] of [[null, 0], ...Array.from({ length: count }, (_, at) => ['ArrowDown', (at + 1) % count]), ['ArrowUp', count - 1], ['ArrowUp', count - 2]]) {
      if (key) { await page.keyboard.press(key); await page.locator(`#${id} [aria-selected="true"]`, { hasText: `${name}-${row}` }).waitFor(); }
      const drawn = await look(id);
      assert.deepEqual({ ...drawn, height: height ? drawn.height : drawn.height < 234 }, { row: `${name}-${row}`, whole: true, inside: true, height: height ?? true, edges: [1, 1, 3] },
        `${where}, row ${row}`);
    }
  }
});

// Card sizes of a 1024×700 window at 100% and 125%, and of a 1400×900 one at 125% and 100%, as measured in the app.
test('drawn: however many lines the box holds, a low card keeps two rows of the @ list, every word inside the box and the remove buttons free', browserTest, async t => {
  const low = { width: 325, height: 204 }, both = { pictured: true, quote: true };
  const page = await cardsPage(t, [{ id: 'low', ...low }, { id: 'zoomed', width: 357, height: 211 }, { id: 'wide', height: 271 }, { id: 'lowest', width: 255, height: 158 },
    { id: 'quote', ...low, quote: true }, { id: 'both', ...low, ...both }, { id: 'chips', ...low, sendTo: 5 }, { id: 'tall', height: 600, ...both },
    { id: 'crowded', width: 255, height: 158, ...both }], { width: 1400, height: 1300 });
  await page.waitForFunction(() => [...document.images].every(image => image.complete && image.naturalWidth));
  const look = id => page.evaluate(card => {
    const all = name => [...document.querySelectorAll(`#${card} ${name}`)], at = node => node.getBoundingClientRect(), box = at(all('.reading-composer')[0]);
    // Whether a click on the node's middle, at each share of its height, is the node's own.
    const free = (node, ...shares) => shares.every(share => {
      const { left, top, width, height } = at(node);
      return node.contains(document.elementFromPoint(left + width / 2, top + height * share));
    });
    return { box: [box.top, box.height], rows: all('[role="option"]').filter(row => free(row, .05, .95)).length, text: at(all('textarea')[0]).height,
      inside: all(':is(textarea, .reading-mention-targets)').every(node => at(node).top > box.top && at(node).bottom < box.bottom),
      buttons: all(':is(.reading-quote button, .reading-user-image-remove)').map(node => free(node, .5)) };
  }, id);
  // Where one line already leaves one row (the lowest card), more lines leave that row.
  const cases = [['low', 2], ['zoomed', 2], ['wide', 2], ['lowest', 1], ['quote', 2, 1], ['both', 2, 2], ['chips', 2], ['tall', 8, 2]];
  for (const [id, rows, buttons = 0] of cases) for (const lines of [1, 3, 5, 7]) {
    const where = `${id}, ${lines} lines`;
    await page.locator(`#${id} textarea`).fill(`${'one\n'.repeat(lines - 1)}@`);
    await page.locator(`#${id} [role="option"]`).nth(8).waitFor();
    const open = await look(id);
    assert.ok(open.rows >= rows && open.inside, `${where}: ${JSON.stringify(open)}`);
    await page.keyboard.press('Escape');
    await page.locator(`#${id} .reading-commands`).waitFor({ state: 'detached' });
    const shut = await look(id);
    assert.deepEqual([shut.box, shut.inside, shut.buttons], [open.box, true, Array(buttons).fill(true)], `${where}, the list closed`);
    if (id === 'tall') assert.equal(shut.text, Math.min(8 + 24 * lines, 140), 'with room to spare the box grows as before');
  }
  // The lowest card cannot hold a picture, a quote and one line at once: the wheel brings each into reach, with the caret in the box.
  await page.locator('#crowded textarea').fill('one\ntwo\nthree');
  for (const [way, part] of [[-300, '.reading-user-image-remove'], [300, 'textarea']]) {
    const card = await page.locator('#crowded').boundingBox();
    await page.mouse.move(card.x + card.width / 2, card.y + 60);
    await page.mouse.wheel(0, way);
    await page.waitForFunction(name => {
      const node = document.querySelector(`#crowded ${name}`), { left, top, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    }, part, { timeout: 5000 * timeoutScale });
  }
});
