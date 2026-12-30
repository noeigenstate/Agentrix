const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { modelLabel, modelName } = require('../src/shared/model-name.ts');
const model = require('../src/features/native-session/native-model.ts');

// The lead's chosen model, depth and speed as the conversation tells them, and a mode switch that meets a change of them.

test('a model name with an empty part is drawn as it was written, never a crash of the window', () => {
  for (const [written, shown] of [['gpt-6.2-', 'GPT-6.2-'], ['gpt-', 'GPT-'], ['gpt--x', 'GPT--X'], ['gemini-4-', 'Gemini 4 '], ['agy:gemini-4--neon', 'Gemini 4  Neon']]) {
    assert.equal(modelName(written), shown);
    assert.doesNotThrow(() => modelLabel([], written), written);
  }
  assert.deepEqual(['gpt-6.2-sol', 'gemini-4-neon', 'claude-opus-5-6'].map(modelName), ['GPT-6.2-Sol', 'Gemini 4 Neon', 'Opus 5.6']);
});

const none = () => null, words = { t: text => text, currentLanguage: () => 'zh' };
const elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
// The conversation's view on real hooks and the real model of main's events; what it draws with is stood in.
function sessionView(t, terminalId) {
  let now = model.emptyModel();
  const stream = createEventStream({ agent: 'codex', transport: 'codex-app-server', projectId: 'p1', terminalId, runtimeSessionId: `rs-${terminalId}` },
    event => { now = model.applyEvents(now, [event]).model; });
  const item = (kind, id) => stream.publish('item.upsert', { kind, status: 'completed', content: { text: id, clientMessageId: id } }, { itemId: id });
  const main = { ask: id => item('user-message', id), say: id => item('agent-message', id),
    runs: (name, fast = false, asked = fast) => stream.publish('routing.updated', { declared: { model: name, fast: asked }, effective: { model: name, fast },
      observed: {}, reason: asked === fast ? null : 'fast_unsupported' }) };
  const NativeToast = () => null, ConversationFeed = () => null, actions = { renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} };
  const parts = { turnOpen: none, latestResult: none, blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false,
    useCommandPalette: () => ({}), useComposerHistory: () => ({ recalled: none }), useMentions: () => ({}), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), memberLabel: none, missedWords: none };
  const nativeEntries = ({ order, items }) => order.map(id => ({ id, role: items[id].kind === 'user-message' ? 'user' : 'assistant', ...(items[id].model && { model: items[id].model }) }));
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: {} }) });
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { './i18n': words, '@phosphor-icons/react': new Proxy({}, { get: () => none }),
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (_box, hints) => hints[0] }, './action-text': { actionText: none },
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, ConversationFeed, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [] }) }, './feed-parts': parts,
    './voice-input': { dictateInto: () => () => {}, voiceBoxChanged() {}, useVoice: () => ({}) }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {},
    './NativeToast': { NativeToast, fastFallbackText: running => `runs ${running}` }, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './useComposerActions.ts': { useComposerActions: () => actions }, './SwitchNotice': { asksChoice: none, asksMode: none },
    './native-entries.ts': { nativeEntries, nativePending: () => ({ prompts: [], queued: new Set(), lost: new Set() }), runningStep: none, sentTexts: () => [], shellRound: none },
    './native-notices.ts': { toldOnce: () => () => true, isNotice: none },
    './native-composer.ts': { composerAction: none, shownCommands: commands => commands }, './native-pictures.ts': { MAX_PICTURES: 4 },
    './native-words': new Proxy({}, { get: (_all, name) => name === 'turnFacts' ? () => ({}) : none }) });
  t.after(() => { harness.dispose(); if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const draw = (props = {}) => elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry: { model: now }, onError() {}, onOpenLink() {},
    handoff: { locked: false, incoming: null, offer() {}, take: none }, ...props }).result);
  // Drawn twice: what an effect of the first drawing sets shows in the second.
  const toasts = props => { draw(props); return draw(props).filter(node => node.type === NativeToast).map(node => node.props.text); };
  stream.publish('session.state', { state: 'idle', reason: null });
  return { main, actions, toasts, before: () => draw().find(node => node.type === ConversationFeed).props.model };
}

test('a model chosen before the first new turn does not rename the turns a reopened conversation already had', t => {
  const { main, before } = sessionView(t, 't-rename');
  main.ask('u1'); main.say('a1'); main.runs('gpt-6.2-sol');
  assert.equal(before(), 'gpt-6.2-sol');
  main.runs('gpt-6.1-sol');
  assert.equal(before(), 'gpt-6.2-sol', 'the choice alone');
  main.ask('u2'); main.say('a2');
  assert.equal(before(), 'gpt-6.2-sol', 'and the turn it writes');
});

test('the note that a chosen speed cannot run waits while its card is hidden or a window covers its place, and is then told once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { main, actions, toasts } = sessionView(t, 't-speed');
  main.runs('gpt-6.2-sol', false, true);
  assert.deepEqual(toasts({ paused: true }), []);
  t.mock.timers.tick(5000);
  actions.panel = { state: 'loading' }; toasts();
  t.mock.timers.tick(5000); actions.panel = null;
  assert.deepEqual(toasts(), ['runs false'], 'seen the moment it can be');
  t.mock.timers.tick(2000);
  assert.deepEqual([toasts(), toasts({ paused: true }), toasts()], [[], [], []]);
});

// A lead with one background task whose CLI takes a new model when the test lets it.
async function leadWithWork(t) {
  const calls = [], taken = Promise.withResolvers(), question = Promise.withResolvers(), events = [];
  const codex = { facts: () => [], usage: { summary: () => ({}) }, create(spec, emit) {
    const stream = createEventStream(spec, emit), work = { known: true, count: 1 };
    const start = async () => { stream.provider('thread'); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'thread' }; };
    return { start, resume: start, snapshot: () => ({ ...stream.snapshot({}), state: 'idle', requests: [] }), activity: () => ({ ...work }), onlyBackground: () => work.count > 0,
      async applyRouting({ model: name }) { calls.push(name); await taken.promise; }, async applyMode() { calls.push('mode'); },
      async stopBackground() { calls.push('stop background'); work.count = 0; }, async close() {} };
  } };
  const router = createRouter({ claude: { facts: () => [] }, codex, emit(event) { events.push(event); if (event.payload.phase === 'awaiting-choice') question.resolve('asked'); },
    settings: { get: () => ({}) }, resolveSpec: () => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: 't', cwd: '/repo', sessionId: 's',
      model: 'gpt-6.1-sol', effort: 'high', fast: false }) });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'codex' });
  const asked = () => events.findLast(event => event.type === 'mode.updated')?.payload;
  return { router, calls, taken, question: question.promise, asked, choose: () => router.applyRouting('t', { model: 'gpt-6.2-sol', effort: 'high', fast: false }),
    stop() { const { changeId, requestId } = asked(); return router.answer('t', runtimeSessionId, requestId, { mode: { changeId, requestId, action: 'now' } }); } };
}

test('a mode switched together with the lead’s model still asks about work in the background, and takes the mode after the model', { timeout: 10000 }, async t => {
  const { router, calls, taken, question, asked, choose, stop } = await leadWithWork(t);
  const chosen = choose(), switched = router.applyMode('t');
  taken.resolve(); await chosen;
  assert.equal(await Promise.race([switched, question]), 'asked', 'not over without a word about the background work');
  assert.deepEqual([calls, asked()?.phase], [['gpt-6.2-sol'], 'awaiting-choice']);
  assert.deepEqual(stop(), { accepted: true });
  assert.equal(await switched, false);
  assert.deepEqual([calls, asked().phase], [['gpt-6.2-sol', 'stop background', 'mode'], 'stable']);
});

test('a model chosen while the mode question is open leaves the question to the owner', { timeout: 10000 }, async t => {
  const { router, calls, taken, asked, choose, stop } = await leadWithWork(t);
  const switched = router.applyMode('t'), chosen = choose();
  assert.equal(asked().phase, 'awaiting-choice');
  taken.resolve(); await chosen;
  assert.equal(asked().phase, 'awaiting-choice');
  assert.deepEqual(stop(), { accepted: true });
  await switched;
  assert.deepEqual(calls, ['gpt-6.2-sol', 'stop background', 'mode']);
});

test('mode switches that wait for the lead’s model keep their order when it is changed again: the newest one holds the question', { timeout: 10000 }, async t => {
  const { router, calls, taken, question, asked, choose, stop } = await leadWithWork(t);
  const chosen = choose(), first = router.applyMode('t');
  const again = router.applyRouting('t', { model: 'gpt-6.3-sol', effort: 'high', fast: false }), later = [router.applyMode('t'), router.applyMode('t')];
  taken.resolve(); await Promise.all([chosen, again, question]);
  assert.deepEqual(await Promise.all([first, later[0]]), [null, null], 'the second took the first back');
  assert.equal(asked().phase, 'awaiting-choice', 'the third asks');
  assert.deepEqual(stop(), { accepted: true });
  assert.equal(await later[1], false, 'the answer is the newest one’s');
  assert.deepEqual(calls, ['gpt-6.3-sol', 'stop background', 'mode']);
});
