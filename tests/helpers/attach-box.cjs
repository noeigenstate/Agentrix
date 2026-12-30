// The message box with the real drafts, for what is attached to a message: main's bridge and the readers of videos and files are fakes a test answers itself.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const React = require('react');
const { hookHarness, rendererLoader } = require('./hook-harness.cjs');
const { stubGlobals } = require('./renderer-fixtures.cjs');
const { createTypedDrafts } = require('../../electron/app/typed-drafts.cjs');
const { createEventStream } = require('../../electron/shared/native-events.cjs');
const drafts = require('../../src/features/native-session/draft-handoff.ts');
const model = require('../../src/features/native-session/native-model.ts');

const picture = name => `data:image/jpeg;base64,${name}`, own = 'data:image/png;base64,AAAA';
const clip = (more = {}) => ({ name: 'demo.mp4', seconds: 42.3, width: 1920, height: 1080, poster: picture('C0'), sheets: [picture('S1'), picture('S2')],
  path: null, said: 'hello', quiet: 'none', ...more });
const none = () => null, REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const settle = async () => { for (let round = 0; round < 60; round++) await Promise.resolve(); };
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, addEventListener() {} };

// A chip as it is drawn, its own small parts included.
const drawn = ({ type, props }) => JSON.stringify(type(props), (_, value) => React.isValidElement(value) && typeof value.type === 'function' && value.type !== none ? value.type(value.props) : value);
// ── Kept over a reload, a restart and a switch ──
function pageStorage() {
  const held = new Map();
  return { getItem: key => held.get(key) ?? null, removeItem: key => { held.delete(key); }, setItem: (key, value) => { held.set(key, value); } };
}
// placed: whether its conversation was read, so what the box held is in it.
async function startApp(t, file, sessionStorage = pageStorage(), { placed = true } = {}) {
  const main = createTypedDrafts({ file, has: () => true, report: assert.fail });
  let answer;
  const nativeSession = { typedDrafts: () => (answer = Promise.resolve({ ok: true, value: structuredClone(main.all()) })),
    keepTyped: async (...args) => { main.keep(...structuredClone(args)); return { ok: true, value: main.all(args[0]) }; } };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession } }) });
  const hooks = { ...React, useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const load = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: none, useNativeEntry: () => undefined, takeHandoff: none } }, REAL);
  const page = load('src/features/native-session/draft-handoff.ts');
  page.useHandoff('t1', null, null); await answer; if (placed) page.placeTyped('t1', []);
  return { page, main, storage: sessionStorage, reads: load('src/features/native-session/draft-reads.ts'), box: () => page.draftsOf('t1').box, unsent: () => page.draftsOf('t1').unsent };
}
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-video-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { file: path.join(dir, 'typed-drafts.json'), pictures: path.join(dir, 'typed-draft-pictures') };
}

const spec = { agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 't1', runtimeSessionId: 'rs1' };
const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) }, words = { t: fill, currentLanguage: () => 'zh' };
function openBox(t, terminalId, { kind = 'local', refuse = () => null, asked = [], failed = false } = {}) {
  const stream = createEventStream(spec, () => {}), reads = [], takes = [], sends = [], parsed = rendererLoader({ ...icons, './i18n': words }, REAL);
  const { latestResult, turnOpen, opensRound } = parsed('src/features/reading/result-round.ts');
  const { splitQuote, withQuote, ownWords } = parsed('src/features/reading/message-quote.ts');
  const { pastedPicture, localFilePath } = parsed('src/features/reading/image-input.ts');
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL);
  for (const [index, { text, images }] of asked.entries())
    stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text, images, clientMessageId: `u${index}` } }, { itemId: `u${index}` });
  if (failed) {
    stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'half' } }, { itemId: 'a' });
    stream.publish('turn.completed', { status: 'failed', error: 'boom' });
  }
  stream.publish('session.state', { state: 'idle', reason: null });
  let history = none, session = { locked: false };
  const parts = { turnOpen, latestResult, splitQuote, withQuote, ownWords, pastedPicture, localFilePath,
    blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false,
    leadMarked: (names, said) => said, missedWords: ([note]) => note?.reason ?? null,
    useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }), ResultActions: function ResultActions() {}, UserImages: function UserImages() {},
    useComposerHistory: ({ messages }) => { history = messages; return { keys: () => false, forget() {}, recalled: () => false }; },
    useMentions: () => ({ addressed: { lead: true, roles: [] }, keys: () => false, trackCaret() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) };
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { getFilePath: ({ name }) => `C:\\videos\\${name}`,
    getState: async () => ({ ok: true, value: { projects: [{ id: 'p1', kind }] } }),
    nativeSession: { send: async (...args) => { sends.push({ text: args[3], images: args[4] }); return refuse() ?? { ok: true, value: {} }; } } } }) });
  const readVideo = (file, options) => new Promise((resolve, reject) => { reads.push({ file, options, resolve, reject });
    options.signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))); });
  const takeFiles = (id, files, room, options) => new Promise(resolve => { takes.push({ id, files, room, options, resolve });
    options.signal.addEventListener('abort', () => resolve({ files: [], error: null })); });
  const mount = () => hookHarness('src/features/native-session/NativeSessionView.tsx', { './i18n': words, ...icons, './feed-parts': parts, './ConversationFeed': feed,
    './video-frames.ts': { VIDEO_ACCEPT: 'video/*', isVideo: ({ type }) => type.startsWith('video/'), readVideo }, './attached-files': { MAX_FILES: 10, takeFiles },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none },
    './voice-input': { dictateInto: () => () => {}, voiceBoxChanged() {}, useVoice: () => ({}) }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './NewConversationAsk': {}, './NativePanel': {},
    './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {}, './TaskLine': { TaskLine: none }, './useNativeCommands.ts': { useNativeCommands: () => [] },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts'].map(name => [`./${name}`, real(`src/features/native-session/${name}`)])),
    './native-words': real('src/features/native-session/native-words.ts') });
  let view = mount();
  t.after(() => view.dispose());
  const entry = { model: model.fromSnapshot(stream.snapshot({})) }, handoff = { incoming: null, offer() {}, take: none };
  const all = () => elements(view.render('NativeSession', { terminalId, projectId: 'p1', handoff: { ...handoff, ...session }, entry, onError() {}, onOpenLink() {} }).result);
  const find = test => all().find(node => test(node.props, node.type))?.props;
  const chipOf = (name = 'VideoChip') => all().find(({ type }) => type.name === name), file = (type, name) => ({ type, name, size: 4 });
  return { all, find, reads, takes, sends, chip: () => chipOf().props, fileChips: () => chipOf('FileChips').props,
    history: () => { all(); return history(); }, file, box: () => find((_, type) => type === 'textarea'),
    seen: () => drawn(chipOf()), chips: () => drawn(chipOf('FileChips')),
    pick: (...files) => { find(({ type }) => type === 'file').onChange({ target: { files, value: 'x' } }); all(); },
    drop: (...files) => { find(props => props.onDrop).onDrop({ preventDefault() {}, dataTransfer: { types: ['Files'], files } }); all(); },
    // Files, after the words copied with them, if any.
    paste: (...given) => { const [said, files] = typeof given[0] === 'string' ? [given[0], given.slice(1)] : ['', given];
      find((_, type) => type === 'textarea').onPaste({ preventDefault() {}, clipboardData: { getData: () => said,
        items: files.map(each => ({ kind: 'file', type: each.type, getAsFile: () => each })) } }); all(); },
    type: value => { find((_, type) => type === 'textarea').onChange({ target: { value } }); all(); },
    enter: async () => { find((_, type) => type === 'textarea').onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await settle(); all(); },
    rows: () => all().filter(node => node.type === 'li').map(node => elements(node).filter(({ type }) => type === 'span' || type === 'p').map(({ props }) => props.children)),
    alerts: () => all().filter(({ props }) => props.role === 'alert').map(({ props }) => props.children),
    lock: () => { session = { locked: true }; all(); }, reopen: () => { view.dispose(); view = mount(); all(); } };
}
function pictureReader(t) { stubGlobals(t, { FileReader: class { readAsDataURL() { this.result = own; queueMicrotask(() => this.onload()); } } }); }

module.exports = { clip, folder, openBox, own, pageStorage, picture, pictureReader, settle, startApp };
