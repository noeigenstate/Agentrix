// What a new user's page keeps when a program is missing or signed out: the conversation that broke off, the words of a failed message, the typed keys.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { appView } = require('./helpers/app-view.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, GONE = '未找到原生 Claude Code，无法通过 API 运行', WHY = 'Claude Code 没有登录。';

// The store under main's own event streams. `snapshot.value` is what main answers; `entry` what the window knows of the pane.
function storeOn(t, asReact = require('react')) {
  const snapshot = { value: null }, sent = [];
  let hear;
  const nativeSession = { onEvent: listener => { hear = listener; return none; }, snapshot: async () => ({ ok: true, value: snapshot.value }),
    send: async (...args) => { sent.push(args[3]); return { ok: true, value: { status: 'queued' } }; } };
  const document = { activeElement: null, hidden: true, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener: none, removeEventListener: none };
  const store = rendererLoader({ react: { ...asReact, useSyncExternalStore: (_subscribe, read) => read() } }, REAL)('src/features/native-session/native-store.ts');
  const cleanups = [() => store.disposeNativeStore()];
  stubGlobals(t, { document, window: Object.assign(new EventTarget(), { agentrix: { nativeSession } }) }, () => cleanups.forEach(run => run()));
  // A session of main's: everything it published, as its snapshot holds it.
  const session = id => {
    const events = [], stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 't', runtimeSessionId: id },
      event => { events.push(event); hear(event); });
    return { ...stream, state: (state, reason = null) => stream.publish('session.state', { state, reason, ...(state === 'starting' ? {} : { conversation: 'c1' }) }),
      refuse: message => stream.publish('error', { code: 'native_cli_required', message, retryable: false, willRetry: false, stage: 'start' }),
      value: (kept = events) => ({ runtimeSessionId: id, lastSequence: events.at(-1).sequence, events: [...kept] }) };
  };
  return { store, session, snapshot, sent, cleanups, entry: () => store.useNativeEntry('t'), shown: () => store.nativeShown(store.useNativeEntry('t')) };
}
const say = (main, id, kind = 'user-message') => main.publish('item.upsert', { kind, status: 'completed', content: { text: id, ...(kind === 'user-message' && { clientMessageId: id }) } }, { itemId: id });

for (const [how, seen] of [['whose session the window read', true], ['whose session went before the window read it', false]]) {
  test(`a conversation that broke off stays after a reconnection ${how} fails, with why at its end, and goes as another opens`, async t => {
    const { store, session, snapshot, entry, shown } = storeOn(t);
    store.ensureNativeSession('t', 'rs1'); await settle();
    const first = session('rs1'); first.state('idle'); say(first, 'u1'); first.state('disconnected', 'process_exit');
    snapshot.value = first.value(); await store.refreshNativeSession('t');
    store.ensureNativeSession('t', null);
    assert.equal(shown(), true, 'main let go of it');
    for (const round of ['rs2', 'rs3']) {
      const again = session(round);
      again.state('starting');
      if (seen) { snapshot.value = again.value(); await store.refreshNativeSession('t'); }
      again.refuse(GONE); again.state('failed', 'native_cli_required'); snapshot.value = null;
      store.ensureNativeSession('t', null); await store.refreshNativeSession('t');
      const { model } = entry();
      assert.deepEqual([shown(), model.order, model.session.state, model.session.reason], [true, ['u1'], 'disconnected', GONE], round);
      assert.equal(store.nativeTells(entry(), GONE), true, 'the card says it once');
    }
    const back = session('rs4'); back.state('starting'); back.state('idle'); snapshot.value = back.value();
    await store.refreshNativeSession('t'); store.ensureNativeSession('t', 'rs4');
    assert.deepEqual([entry().model.identity.runtimeSessionId, entry().before], ['rs4', undefined]);
  });
}

test('a refresh asked while an older read is on its way is answered by its own read, also where a conversation that broke off shows', async t => {
  const { store, session, snapshot, entry } = storeOn(t), first = (store.ensureNativeSession('t', 'rs1'), session('rs1'));
  first.state('idle'); say(first, 'u1'); first.state('disconnected', 'process_exit');
  snapshot.value = first.value(); await store.refreshNativeSession('t'); await settle();
  const older = store.refreshNativeSession('t'), back = session('rs2');
  back.state('idle'); snapshot.value = back.value();
  assert.deepEqual([await store.refreshNativeSession('t'), entry().model.identity.runtimeSessionId, await older], [true, 'rs2', true]);
});

test('a session the owner stopped, and one that broke off with nothing said, still make way for the start screen', async t => {
  for (const [state, words] of [['stopped', true], ['disconnected', false]]) {
    const { store, session, snapshot, shown } = storeOn(t), main = (store.ensureNativeSession('t', 'rs1'), session('rs1'));
    main.state('idle'); if (words) say(main, 'u1'); main.state(state);
    snapshot.value = main.value(); await store.refreshNativeSession('t'); store.ensureNativeSession('t', null);
    assert.equal(shown(), false, state);
    store.disposeNativeStore();
  }
});

// The view of that session on the real store, entries and result; the feed's parts are stand-ins.
function viewOn(t) {
  const on = storeOn(t), icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
  const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match), currentLanguage: () => 'zh' };
  const { latestResult, turnOpen, opensRound } = require('../src/features/reading/result-round.ts'), { splitQuote } = require('../src/features/reading/message-quote.ts');
  const { blocks } = require('../src/features/reading/useVisibleTail.ts');
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL), native = name => real(`src/features/native-session/${name}.ts`);
  const ResultActions = () => null, ConversationFeed = () => null, keys = () => false;
  const parts = { turnOpen, latestResult, blocks, splitQuote, ResultActions, commandList: none, composerAria: () => ({}), isCommandDraft: keys, leadMarked: (_, text) => text,
    memberLabel: target => target.name, withQuote: (_, text) => text, missedWords: () => '', useCommandPalette: () => ({ open: false, keys, dismiss: none }),
    useComposerHistory: () => ({ keys, forget: none, recalled: keys }), useMentions: () => ({ keys, trackCaret: none, focused: none, proving: none, readTeam: async () => null }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom: none, holdPosition: none, following: () => true }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }) };
  const view = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './feed-parts': parts, './native-store.ts': on.store,
    './ConversationFeed': { ConversationDecorations: { Provider: none }, ConversationFeed, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [], lead: null }) },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: () => '' }, './action-text': { actionText: none },
    './voice-input': { dictateInto: () => none, useVoice: () => ({}), voiceBoxChanged: none }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {}, './TaskLine': {},
    './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {}, './useNativeCommands.ts': { useNativeCommands: () => [] },
    './SwitchNotice': { asksChoice: keys, asksMode: keys }, './useComposerActions.ts': { useComposerActions: () => ({ menu: null, panel: null, told: null, forget: none, close: none }) },
    ...Object.fromEntries(['native-entries', 'native-notices', 'native-composer', 'native-pictures'].map(name => [`./${name}.ts`, native(name)])), './native-words': native('native-words') });
  on.cleanups.push(() => view.dispose());
  // The earlier rounds told as failed: where each stands, its words and its retry.
  const failures = () => elements(view.render('NativeSession', { terminalId: 't', projectId: 'p', entry: on.entry(), autoFocus: false, onError: none, onOpenLink: none,
    handoff: { locked: false, incoming: null, offer: none, take: none } }).result).find(({ type }) => type === ConversationFeed).props.inserts
    .filter(({ key }) => key.startsWith('failed:')).map(({ key, at, node }) => ({ key, at, words: elements(node).find(({ type }) => type === 'p').props.children,
      retry: elements(node).find(({ type }) => type === ResultActions)?.props.onRetry }));
  return { ...on, failures };
}

test('a message that failed keeps its words and its retry after the next round and a new read of the session, until it is sent again', async t => {
  const { store, session, snapshot, sent, entry, failures } = viewOn(t), main = (store.ensureNativeSession('t', 'rs1'), session('rs1'));
  await settle();
  const round = (id, status) => { main.turn(`turn-${id}`); main.publish('turn.started', { origin: 'user', clientMessageId: id }); say(main, id);
    if (status === 'completed') say(main, `a-${id}`, 'agent-message');
    main.publish('turn.completed', { status, error: null, ...(status === 'failed' && { message: WHY }) }); main.state('idle'); };
  main.state('idle'); snapshot.value = main.value(); await store.refreshNativeSession('t');
  round('u1', 'failed');
  assert.deepEqual(failures(), [], 'the newest is told at the end of the conversation');
  round('u2', 'completed');
  // Main's later snapshot no longer holds the end of the failed turn.
  snapshot.value = main.value(main.snapshot?.().events ?? []); await store.refreshNativeSession('t');
  const [told, ...more] = failures();
  assert.deepEqual([told.key, told.words, told.at, more.length], ['failed:turn-u1', WHY, entry().model.items.u1.at, 0]);
  told.retry(); await settle();
  assert.deepEqual([sent, failures().map(({ words, retry }) => [words, retry])], [['u1'], [[WHY, undefined]]], 'sent once, and not offered again');
});

test('the project the dialog added takes the keyboard to its message box in the commit the dialog closes with; a cancelled dialog moves nothing', async t => {
  const focused = [], AddProjectDialog = none, AppMenu = none, projects = ['p'];
  let layer = null, tell;
  const workspace = () => ({ projects: projects.map(id => ({ id, name: id, path: `/${id}`, terminals: [] })), settings: {} });
  const panel = id => ({ querySelectorAll: selector => selector.startsWith('.reading-composer') ? [{ getClientRects: () => [1], focus() { focused.push(id); page.activeElement = this; } }] : [],
    getClientRects: () => [1], focus: none, scrollIntoView: none });
  const page = { activeElement: null, querySelector: selector => /data-project-id="(\w+)"/.exec(selector) ? panel(/data-project-id="(\w+)"/.exec(selector)[1]) : layer, querySelectorAll: () => [] };
  stubGlobals(t, { CSS: { escape: id => id } });
  const app = appView(t, { bridge: { onState: fn => { tell = fn; fn(workspace()); return none; } }, dom: page, './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: null, focus: none }) },
    './AddProjectDialog': { AddProjectDialog }, './AppMenu': { AppMenu, NAV_ICON_SIZE: 16 } });
  const held = name => app.render().find(({ props }) => props[name]).props, dialog = () => held('onAdded'), open = () => { held('onAddProject').onAddProject(); app.render(); };
  open(); dialog().onClose(); app.render();
  assert.deepEqual(focused, []);
  for (const [id, over, expected] of [['q', null, ['q']], ['r', {}, ['q']]]) {
    layer = over; open(); projects.push(id); tell(workspace());
    const { onAdded, onClose } = dialog(); onAdded(); onClose(); app.render();
    assert.deepEqual(focused, expected, over ? 'not from under another window' : 'its own box');
  }
});
