const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { harness, opening, textBlock, finish, stream } = require('./fixtures/claude-real.cjs');
const { waitFor } = require('../scripts/wait.mjs');

// A background sub-agent that waits for the owner after the main turn ended is stopped as a turn is. The view runs on real hooks and main's own event stream,
// with the reading view's parts stood in and main a fake bridge.
const none = () => null, REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, realCli = process.env.AGENTRIX_REAL_CLAUDE;
const model = require('../src/features/native-session/native-model.ts');
const settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };

function sessionView(t, terminalId, latestResult = none) {
  const main = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId, runtimeSessionId: 'rs1' }, () => {});
  const stops = [], answers = [], lists = { mention: false, palette: false };
  const interrupt = (...args) => { stops.push(args); return new Promise(resolve => answers.push(resolve)); };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession: { interrupt } } }), document: { documentElement: { dataset: {}, lang: '' }, addEventListener() {} } });
  const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) }, words = { t: text => text, currentLanguage: () => 'zh' };
  const parts = { latestResult, turnOpen: () => false, opensRound: () => false, splitQuote: text => ({ quote: null, who: null, rest: text }) };
  const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': parts }, REAL), feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none,
    useLeadSpeaker: () => ({ name: '总指挥', members: [] }) };
  const view = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './ConversationFeed': feed,
    './feed-parts': { ...parts, blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (names, text) => text, missedWords: none,
      withQuote: (quote, text) => text, useCommandPalette: () => ({ open: lists.palette, keys: () => false, dismiss() {} }),
      useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }),
      useMentions: () => ({ addressed: { lead: true, roles: [] }, keys: () => lists.mention, trackCaret() {}, focused() {} }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }),
      useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }) },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none },
    './voice-input': { dictateInto: () => () => {}, voiceBoxChanged() {}, useVoice: () => ({}) }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {}, './NewConversationAsk': {}, './NativePanel': {}, './TaskLine': {},
    './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {}, './useNativeCommands.ts': { useNativeCommands: () => [] },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    './SwitchNotice': { asksChoice: () => false, asksMode: () => false }, './native-words': real('src/features/native-session/native-words.ts'),
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts'].map(name => [`./${name}`, real(`src/features/native-session/${name}`)])) });
  t.after(() => view.dispose());
  const props = { terminalId, projectId: 'p1', handoff: { locked: false, incoming: null, offer() {}, take: none }, onError() {}, onOpenLink() {} };
  const all = () => elements(view.render('NativeSession', { ...props, entry: { model: model.fromSnapshot(main.snapshot({})) } }).result);
  const state = value => main.publish('session.state', { state: value, reason: null });
  state('running'); main.publish('turn.started', { origin: 'user', clientMessageId: null });
  return { stops, answers, lists, state, publish: main.publish, stop: () => all().find(node => node.type === 'button' && node.props['aria-label'] === '中断（Esc）')?.props,
    // What the conversation's end says in quiet lines and in alerts.
    told: () => { const nodes = all(), said = type => nodes.filter(node => node.type === 'p' && node.props.className === type).map(node => [node.props.children].flat().filter(Boolean).join(''));
      return { quiet: said('reading-status'), alert: said('form-error') }; },
    error: () => all().find(node => node.props.role === 'alert')?.props.children,
    esc: () => { let taken = false; all().find(node => node.type === 'textarea').props.onKeyDown({ key: 'Escape', nativeEvent: {}, preventDefault() { taken = true; } }); return taken; },
    // The main turn ends and what its background sub-agent asks stays open; then nothing is asked any more.
    helperWaits() { main.publish('request.opened', { requestId: 'q1', kind: 'command', blocking: true, title: 'Bash' }); main.publish('turn.completed', { status: 'completed' }); state('waiting'); },
    helperGone() { main.publish('request.resolved', { requestId: 'q1', resolution: 'cancelled', reason: null }); state('idle'); } };
}

test('a background sub-agent that waits after the main turn ended has the normal stop, by its button and by Esc, until nothing waits', async t => {
  const view = sessionView(t, 't-wait');
  view.helperWaits();
  assert.deepEqual([view.stop()?.disabled, view.stop()?.['aria-busy']], [false, false]);
  view.stop().onClick();
  assert.deepEqual([view.stops, view.stop()['aria-busy']], [[['t-wait', 'rs1']], true], 'the session’s own stop, told at once');
  assert.deepEqual([view.esc(), view.stops.length], [true, 2]);
  view.helperGone();
  view.answers.forEach(answer => answer({ ok: true })); await settle();
  assert.deepEqual([view.stop(), view.esc(), view.stops.length, view.error()], [undefined, false, 2, undefined], 'an idle session has none');
  view.helperWaits();
  assert.equal(view.stop()['aria-busy'], false, 'a later wait begins with a stop not yet asked');
});

test('Esc closes an open list first and stops the background work only with none open', t => {
  const view = sessionView(t, 't-order');
  view.helperWaits();
  for (const list of ['mention', 'palette']) { view.lists[list] = true; assert.deepEqual([view.esc(), view.stops.length], [false, 0], list); view.lists[list] = false; }
  assert.deepEqual([view.esc(), view.stops.length], [true, 1]);
});

test('a stop asked in the turn is over with it, and one main refuses is told although the card it cancelled is gone', async t => {
  const view = sessionView(t, 't-refused');
  view.stop().onClick();
  assert.equal(view.stop()['aria-busy'], true);
  view.helperWaits();
  assert.equal(view.stop()['aria-busy'], false);
  view.stop().onClick(); view.helperGone(); view.stop();
  view.answers[1]({ ok: false, error: '停止失败' }); await settle();
  assert.equal(view.error(), '停止失败');
});

const DENIED = '换总指挥期间已自动拒绝：它要运行命令';
const denial = (view, code = 'switch_request_denied', message = DENIED) => view.publish('error', { code, message, retryable: false, willRetry: false, stage: 'switch' });
const says = (view, id, text) => view.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: id } }, { itemId: `item-${id}` });

test('a request denied automatically is a quiet line after a turn that ended with a reply and in a stopped one, also through a turn the agent began, until the next message', t => {
  for (const [status, id] of [['completed', 't-denied-reply'], ['interrupted', 't-denied-stop']]) {
    const view = sessionView(t, id, () => ({ kind: 'text', anchor: null }));
    says(view, 'c1', 'do it'); view.publish('turn.completed', { status }); view.state('idle'); view.told();
    denial(view);
    assert.deepEqual(view.told(), { quiet: [DENIED], alert: [] }, `${status}: one quiet line, and no start that failed`);
    view.state('running'); view.publish('turn.started', { origin: 'automatic', clientMessageId: null });
    assert.deepEqual(view.told().quiet, [DENIED], 'a turn nobody asked for takes nothing back');
    says(view, 'c2', 'go on');
    assert.deepEqual(view.told(), { quiet: [], alert: [] }, 'the next message ends it');
    denial(view, 'permission_denied', 'Claude Code 自动拒绝了 Bash 操作，没有执行。');
    assert.deepEqual(view.told().quiet, ['Claude Code 自动拒绝了 Bash 操作，没有执行。'], 'the CLI’s own denial is told alike');
  }
});

test('a turn that failed keeps the provider’s reason beside an automatic denial', t => {
  const reasons = [], view = sessionView(t, 't-denied-failed', (entries, { failure }) => { reasons.push(failure); return { kind: 'failed', failure, anchor: null }; });
  says(view, 'c1', 'do it'); denial(view);
  view.publish('turn.completed', { status: 'failed', error: 'API 请求失败，本轮未能完成。', message: 'API 请求失败，本轮未能完成。' }); view.state('idle');
  assert.deepEqual([view.told(), reasons.at(-1)], [{ quiet: [DENIED], alert: [] }, 'API 请求失败，本轮未能完成。']);
});

test('real Claude Code: a stop while only a background sub-agent waits ends that sub-agent', { skip: !realCli && 'set AGENTRIX_REAL_CLAUDE', timeout: 60000 }, async t => {
  const call = (name, input) => [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }, { type: 'content_block_stop', index: 0 }];
  let main = null;
  const h = await harness(t, (data, response) => {
    const text = JSON.stringify(data.messages), results = text.includes('"tool_result"');
    if (!text.includes('MAIN_TASK')) return [opening(data), ...call('Bash', { command: 'node -e "require(\'fs\').writeFileSync(\'made.txt\',\'1\')"', description: 'make' }), ...finish('tool_use')];
    if (!results) return [opening(data), ...call('Agent', { description: 'helper', prompt: 'HELPER_TASK', subagent_type: 'general-purpose', run_in_background: true }), ...finish('tool_use')];
    if (main) return [opening(data), ...textBlock(0, 'NOTED'), ...finish('end_turn')];
    main = () => response.end(stream([...textBlock(0, 'MAIN DONE'), ...finish('end_turn')]));
    return { events: [opening(data)], hold: true };
  });
  const events = [], of = type => events.filter(event => event.type === type).map(event => event.payload);
  const session = createClaudeSession({ agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't',
    runtimeSessionId: randomUUID(), cwd: h.cwd, env: h.env, model: 'claude-sonnet-4-5', permissions: 'ask' }, event => events.push(event), { loadSdk: async () => h.sdk,
    resolveExecutable: async () => realCli, credentials: { read: () => h.env.ANTHROPIC_API_KEY }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  t.after(() => session.close());
  await session.start(); await session.send({ clientMessageId: randomUUID(), text: 'MAIN_TASK' });
  await waitFor(() => main && of('request.opened').length, 'the sub-agent asks while the main turn runs');
  main();
  await waitFor(() => of('session.state').at(-1).state === 'waiting' && of('turn.completed').length, 'only the sub-agent waits');
  assert.equal(session.activity().count, 1);
  await session.interrupt({});
  await waitFor(() => session.activity().count === 0, 'the sub-agent has ended');
  await waitFor(() => of('session.state').at(-1).state === 'idle', 'the session rests');
  assert.deepEqual([of('request.opened').length, fs.existsSync(path.join(h.cwd, 'made.txt'))], [1, false], 'it asked no more and ran nothing');
  await session.close(); // before the harness removes the folder the CLI runs in
});
