// Every round its source calls failed says why, once, with the actions a failure has, wherever it stopped; its retry sends the owner's own message. The view
// runs on the real model, entries and result; its events come from main's own stream, and for the refused key from main's own Claude session and router.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { applyEvents, emptyModel } = require('../src/features/native-session/native-model.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match), currentLanguage: () => 'zh' };
const pure = rendererLoader({ ...icons, './i18n': words }, REAL), { latestResult, turnOpen, opensRound, resultActions } = pure('src/features/reading/result-round.ts');
const { splitQuote } = pure('src/features/reading/message-quote.ts'), { blocks } = pure('src/features/reading/useVisibleTail.ts');
const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL), native = name => real(`src/features/native-session/${name}.ts`);
const WHY = 'Claude Code 没有登录或登录已过期。', GO_ON = '继续';

// A card's session, given main's events by `hear`.
function card(t, terminalId) {
  const parts = { turnOpen, latestResult, blocks, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (names, text) => text, memberLabel: target => target.name,
    withQuote: (quote, text) => text, splitQuote, ResultActions() {}, missedWords: () => '', useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }),
    useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }),
    useMentions: () => ({ keys: () => false, trackCaret() {}, focused() {}, proving: none, readTeam: async () => null }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {}, following: () => true }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }) };
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [], lead: null }) }, sends = [];
  const nativeSession = { send: async (...args) => { sends.push(args.slice(3, 5)); return { ok: true, value: { status: 'queued' } }; } };
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener() {}, removeEventListener() {} },
    window: Object.assign(new EventTarget(), { agentrix: { nativeSession } }) }, () => harness.dispose());
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './feed-parts': parts, './ConversationFeed': feed,
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none },
    './voice-input': { dictateInto: () => none, useVoice: () => ({}), voiceBoxChanged() {} }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    ...Object.fromEntries(['native-entries', 'native-notices', 'native-composer', 'native-pictures'].map(name => [`./${name}.ts`, native(name)])), './native-words': native('native-words') });
  let model = emptyModel();
  const nodes = () => elements(harness.render('NativeSession', { terminalId, projectId: 'p', entry: { model }, handoff: { locked: false, incoming: null, offer() {}, take: none },
    autoFocus: false, onError() {}, onOpenLink() {} }).result);
  // How the latest round's end is told: each reason and each row of actions there is, and whether a result stands on something the feed draws.
  const told = () => {
    const all = nodes(), decorations = all.find(node => node.type === feed.ConversationDecorations.Provider).props.value, { anchor } = decorations;
    const rows = [...all, ...elements(decorations.afterResult)].filter(node => node.type === parts.ResultActions).map(node => node.props);
    const grouped = all.find(node => node.type === feed.ConversationFeed).props.grouped;
    const held = !!anchor && grouped.some(block => block.kind === 'tools' ? block.entries.some(({ id }) => id === anchor) : block.entry.id === anchor && !block.entry.internal);
    return { why: [...all.filter(node => node.props.role === 'alert').map(node => [node.props.children].flat().join('')), ...held ? rows.map(({ result }) => result.facts.message) : []],
      actions: rows.map(({ result, canSend }) => resultActions(result, { canSend }).map(({ id, disabled }) => disabled ? `${id}!` : id)), rows };
  };
  return { hear: event => { model = applyEvents(model, [event]).model; }, nodes, told, sends, retry: async () => { told().rows[0].onRetry(); await settle(); return sends; } };
}

// The same card with main's stream, and the words a round is made of.
function session(t, id) {
  const view = card(t, id), main = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: id, runtimeSessionId: id }, view.hear);
  const upsert = (itemId, kind, content) => main.publish('item.upsert', { kind, status: 'completed', content }, { itemId });
  const ask = (id, more = {}) => upsert(id, 'user-message', { text: id, clientMessageId: id, ...more });
  const begin = (id, more) => { main.turn(`turn-${id}`); main.publish('turn.started', { origin: more?.internal ? 'automatic' : 'user', clientMessageId: id }); ask(id, more); };
  const end = (status = 'failed') => { main.publish('turn.completed', { status, error: null, ...(status === 'failed' && { message: WHY }) });
    main.publish('session.state', { state: 'idle', reason: null }); view.nodes(); };
  main.publish('session.state', { state: 'idle', reason: null }); view.nodes();
  return { ...view, main, ask, begin, end, say: id => upsert(id, 'agent-message', { text: id }), run: id => upsert(id, 'command', { command: id, exitCode: 0, output: '' }),
    goOn: (id = 'go') => begin(id, { text: GO_ON, internal: true }) };
}
const FAILED = { why: [WHY], actions: [['retry', 'continue']] }, shown = view => { const { why, actions } = view.told(); return { why, actions }; };

// What main publishes as the saved key is refused and then the sign-in too, from its own session and router over a stand-in for Claude Code.
async function refusedTwice(t, hear, half) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-failed-round-')), data = path.join(root, 'data'), fake = fakeSdk({ auto: false }), events = [];
  fs.mkdirSync(data, { mode: 0o700 });
  const spec = { agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: root,
    env: { PATH: '', HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude') } };
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value).reverse(), decryptString: value => Buffer.from(value).reverse().toString() };
  const claude = createClaudeRuntime({ directory: data, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'synthetic-only',
    inspectCli: async () => ({ status: 'ok', version: '2.1.318' }), connectionSpec: () => spec });
  claude.credentials.save(['sk', 'ant', 'api03', 'failed-round-offline-only'].join('-')); claude.observeCli({ status: 'ok', version: '2.1.318' });
  const router = createNativeSessions({ directory: data, claude, resolveSpec: () => spec, emit: event => { events.push(event); hear(event); } });
  t.after(async () => { await router.close(); await claude.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const say = (id, text, more) => fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: id,
    message: { id: randomUUID(), content: [{ type: 'text', text }], ...(more && { model: '<synthetic>' }) }, ...more });
  const refuse = (id, text) => { say(id, text, { error: 'authentication_failed' });
    fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: id, user_message_uuids: [id], subtype: 'success',
    is_error: true, result: text, terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }); };
  const { runtimeSessionId } = await router.start('t', { agent: 'claude' });
  await router.send('t', runtimeSessionId, { clientMessageId: 'm1', text: '第一句话' }); await waitFor(() => fake.inputs.length === 1, 'the message');
  if (half) say('m1', '先做一半。');
  refuse('m1', 'Invalid API key · Please run /login'); await waitFor(() => fake.inputs.length === 2, 'the 继续 on the sign-in');
  refuse(fake.inputs[1].uuid, 'Not logged in · Please run /login');
  await waitFor(() => events.filter(event => event.type === 'turn.completed').length === 2 && router.snapshot('t').state === 'idle', 'the second refusal');
  return events;
}
for (const half of [false, true]) test(`a key and then the sign-in refused${half ? ' after half an answer' : ''}: the reason and a retry of the owner’s message, once`, async t => {
  const view = card(t, 't'), events = await refusedTwice(t, view.hear, half), { why, actions } = shown(view);
  assert.ok(events.some(({ type, payload }) => type === 'session.notice' && payload.code === 'sign_in_route')
    && events.some(({ payload }) => payload.content?.internal), 'the switch is told and carried on');
  assert.deepEqual([why.length, actions], [1, [['retry', 'continue']]]);
  assert.match(why[0], /登录/);
  assert.deepEqual(await view.retry(), [['第一句话', undefined]]);
});

test('a failed round says why and offers its actions wherever it stopped, and retry sends what the owner asked', async t => {
  const compacted = view => view.main.publish('context.compacted', { trigger: 'auto', preTokens: null, postTokens: null }), 
    PICTURE = 'data:image/png;base64,AAAA';
  const letter = view => view.main.publish('item.upsert', { kind: 'letter', status: 'completed', content: {},
    letter: { no: 1, from: 'manager', to: 'researcher', kind: 'word', title: '', text: 'x', at: 1 } }, { itemId: 'l1' });
  const cases = {
    'at a compaction line': [view => compacted(view)], 'at a letter': [letter],
    'at a change of the model': [view => view.main.publish('routing.updated', { declared: { model: 'a' }, observed: { model: 'b' }, reason: 'model_mismatch' })],
    'at a step': [view => view.run('look')], 'at words and a compaction line': [view => { view.say('half'); compacted(view); }],
    'at a notice of a role’s end': [view => { view.run('look'); view.ask('wake', { internal: true }); }],
    'at a message that joined it, then a notice': [view => { view.run('look'); view.ask('more'); view.ask('wake', { internal: true }); }, 'u1\n\nmore'],
    'at the 继续': [view => { view.end(); view.goOn(); }], 'at the 继续 after a step': [view => { view.run('look'); view.end(); view.goOn(); }],
    'at the second 继续': [view => { view.say('half'); view.end(); view.goOn('go1'); view.say('more'); view.end(); view.goOn('go2'); }],
    'at words after the 继续': [view => { view.say('half'); view.end(); view.goOn(); view.say('rest'); }],
  };
  for (const [name, [stop, asked = 'u1']] of Object.entries(cases)) {
    const view = session(t, name); view.begin('u0'); view.say('a0'); view.end('completed');
    view.begin('u1', { images: [PICTURE] }); stop(view); view.end();
    assert.deepEqual(shown(view), FAILED, name);
    assert.deepEqual(await view.retry(), [[asked, [PICTURE]]], name);
  }
});

test('a 继续 that came back or may have arrived takes no retry from the message it went on with', t => {
  for (const status of ['rejected', 'unknown']) for (const half of [false, true]) {
    const view = session(t, `${status}-${half}`); view.begin('u1'); if (half) view.say('half'); view.end();
    view.goOn(); view.main.publish('input.receipt', { clientMessageId: 'go', status }); view.end();
    assert.deepEqual([shown(view), view.told().rows[0].result.request], [FAILED, 'u1'], `${status}, ${half}`);
  }
});

test('a round a notice of main’s began says why too, and offers no retry of the answered message before it', t => {
  const view = session(t, 'wake'); view.begin('u1'); view.say('a1'); view.end('completed');
  view.begin('wake', { internal: true }); view.end();
  assert.deepEqual(shown(view), { why: [WHY], actions: [['continue']] });
});

test('a round that was stopped, finished or still runs is told as before', t => {
  const user = (id, more) => ({ id, at: 1, role: 'user', text: id, ...more }), said = id => ({ id, at: 2, role: 'assistant', text: id });
  const go = user('go', { text: GO_ON, internal: true });
  const read = (entries, more) => { const result = latestResult(entries, { idle: true, interrupted: false, ...more });
    return result && [result.kind, result.anchor, result.request, result.asks.length]; };
  const stopped = { interrupted: true, stopped: true, failure: WHY };
  assert.deepEqual([read([user('u1'), said('a1')]), read([user('u1'), said('a1'), go, said('a2')])], [['text', 'a1', 'u1', 1], ['text', 'a2', '', 0]]);
  assert.deepEqual([read([user('u1')], stopped), read([user('u1'), said('a1')], stopped),
    read([user('u1'), said('a1'), go], stopped)], [null, ['failed', 'a1', 'u1', 1], null]);
  assert.equal(read([user('u1'), go], { idle: false, failure: WHY }), null);
  const view = session(t, 'runs'); view.begin('u1'); view.end(); view.goOn(); view.main.publish('session.state', { state: 'running', reason: null });
  assert.deepEqual(shown(view), { why: [], actions: [] }, 'nothing is told while the 继续 is at work');
});
