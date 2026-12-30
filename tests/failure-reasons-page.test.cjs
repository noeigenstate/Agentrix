// Whoever sees a message come back or a turn fail reads why and what to do next: the page's part. The view runs on the real model, drafts, words and entries;
// the reading view's parts are stood in, main is a fake bridge and its events come from main's own stream.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { applyEvents, emptyModel, fromSnapshot } = require('../src/features/native-session/native-model.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match), currentLanguage: () => 'zh' };
const pure = rendererLoader({ ...icons, './i18n': words }, REAL);
const { latestResult, turnOpen, opensRound } = pure('src/features/reading/result-round.ts'), { splitQuote } = pure('src/features/reading/message-quote.ts');
const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote } }, REAL);
const { refusalWords, reasonWords } = real('src/features/native-session/native-words.ts');
const rooms = require('../src/features/reading/room-mentions.ts'), store = require('../src/features/native-session/draft-handoff.ts');
const FULL = '请先登录 Codex。运行 codex login 后再发一次。', LIST = '总指挥 未送达：';

// A card's session. main: its event stream; answer: what a send is told; members: main's word on each member; reload: the page reads main's snapshot anew.
// team: how main lists the members; lead: the lead's role by name, which it has in team mode only.
function card(t, terminalId, { members = [], team = async () => null, lead = none, agent = 'claude', transport = 'claude-sdk', answer = async () => ({ ok: true, value: { status: 'queued' } }) } = {}) {
  const parts = { turnOpen, latestResult, blocks: entries => entries, commandList: none, composerAria: () => ({}), isCommandDraft: () => false, leadMarked: (names, text) => text,
    memberLabel: target => target.name, withQuote: (quote, text) => text, splitQuote, opensRound, pastedPicture: data => data.items[0], UserImages() {}, ResultActions: function ResultActions() {}, PendingPromptEntries: function PendingPromptEntries() {},
    missedWords: missed => missed.map(({ name, status, reason }) => `${name} ${status === 'unknown' ? '送达状态未知' : '未送达'}${reason ? `：${reason}` : ''}`).join('；'), sendToRoom: rooms.sendToRoom,
    useCommandPalette: () => ({ open: false, keys: () => false, dismiss() {} }), useComposerHistory: () => ({ keys: () => false, forget() {}, recalled: () => false }),
    useMentions: () => ({ keys: () => false, trackCaret() {}, focused() {}, proving: none, readTeam: team }),
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {}, following: () => true }), useVisibleTail: () => ({ earlier: 0, hasEarlier: false }) };
  const feed = { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', members: [], lead: lead() }) }, sends = [];
  const nativeSession = { send: async (...args) => { sends.push(args); return answer(args[2]); }, interrupt: async () => ({ ok: false, error: 'brand_new_code' }) };
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener() {}, removeEventListener() {} },
    window: Object.assign(new EventTarget(), { agentrix: { nativeSession, room: { send: async (_project, _terminal, { messageId }) => ({ ok: true, value: { messageId, deliveries: members } }) } } }) }, () => harness.dispose());
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, './feed-parts': parts, './ConversationFeed': feed,
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none },
    './voice-input': { dictateInto: () => none, useVoice: () => ({}), voiceBoxChanged() {} }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {},
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) },
    ...Object.fromEntries(['native-entries.ts', 'native-notices.ts', 'native-composer.ts', 'native-pictures.ts', 'native-words'].map(name =>
      [`./${name}`, real(`src/features/native-session/${name.replace(/(\.ts)?$/, '.ts')}`)])) });
  const main = createEventStream({ agent, transport, projectId: 'p1', terminalId, runtimeSessionId: terminalId }, event => { model = applyEvents(model, [event]).model; });
  let model = emptyModel();
  const nodes = () => elements(harness.render('NativeSession', { terminalId, projectId: 'p1', entry: { model }, handoff: { locked: false, incoming: null, offer() {}, take: none },
    autoFocus: false, onError() {}, onOpenLink() {} }).result);
  const texts = className => nodes().filter(node => node.props.className === className).map(node => [node.props.children].flat().filter(Boolean).join(''));
  const view = { main, sends, nodes, why: () => texts('reading-notice-why'), alerts: () => texts('form-error'), box: () => nodes().find(node => node.type === 'textarea').props };
  view.reload = () => { model = fromSnapshot(main.snapshot({})); nodes(); };
  view.send = async text => { view.box().onChange({ target: { value: text } }); view.box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await settle(); nodes(); return sends.at(-1)[2]; };
  view.receipt = (clientMessageId, status, reason) => { main.publish('input.receipt', { clientMessageId, status, ...(reason && { reason }) }); nodes(); };
  view.ask = (id, item = id) => main.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: id, clientMessageId: id } }, { itemId: item });
  view.say = id => main.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: id } }, { itemId: id });
  view.begin = id => { main.turn(`turn-${id}`); main.publish('turn.started', { origin: 'user', clientMessageId: id }); };
  view.end = (status, said = {}) => { main.publish('turn.completed', { status, error: null, ...said }); main.publish('session.state', { state: 'idle', reason: null }); nodes(); };
  // The retry of the latest round, in the tail or under its result; none when the page offers none.
  view.retry = () => { const all = nodes(), after = all.find(node => node.type === feed.ConversationDecorations.Provider).props.value.afterResult;
    return [...all, ...elements(after)].find(node => node.type === parts.ResultActions)?.props; };
  view.paste = type => { view.box().onPaste({ clipboardData: { items: [{ getAsFile: () => ({ type, size: 4 }) }] }, preventDefault() {} }); nodes(); };
  view.unsent = () => nodes().filter(node => node.type === 'li').map(node => elements(node).flatMap(({ props: { children } }) => typeof children === 'string' ? children : []));
  view.takeBack = index => { nodes().filter(node => node.props.children === '取回')[index].props.onClick(); nodes(); };
  view.pending = () => nodes().find(node => node.type === feed.ConversationFeed).props.inserts.filter(insert => insert.pending).map(({ node }) => node.props);
  view.cards = () => nodes().find(node => node.type === feed.ConversationFeed).props.inserts.filter(insert => insert.pending).map(({ node }) => node.props.unconfirmedNote);
  main.publish('session.state', { state: 'idle', reason: null }); nodes();
  return view;
}

test('a message refused after it was accepted comes back with the reason of its receipt; a fuller one replaces a general one, never the other way round', async t => {
  const view = card(t, 'why-1'), id = await view.send('hello');
  view.receipt(id, 'rejected', 'input_rejected');
  assert.deepEqual(view.why(), [`${LIST}Claude Code 没有收下这条消息，请再发一次。`]);
  view.receipt(id, 'rejected', FULL); assert.deepEqual(view.why(), [LIST + FULL]);
  view.receipt(id, 'rejected', 'wake_failed'); view.receipt(id, 'rejected'); assert.deepEqual(view.why(), [LIST + FULL]);
  const other = await view.send('again'); view.receipt(other, 'rejected');
  assert.equal(view.why()[1], `${LIST}Claude Code 没有说明原因，请再发一次。`);
});

test('the answer that brings the code after the event brought the sentence keeps the sentence', async t => {
  const view = card(t, 'why-2', { answer: async id => { view.receipt(id, 'rejected', FULL); return { ok: true, value: { status: 'rejected', reason: 'sdk_failed' } }; } });
  await view.send('hello'); assert.deepEqual([view.why(), view.alerts()], [[LIST + FULL], []]);
});

test('each code main may return has words that name the tool or what happened, and an unknown one is never shown', async t => {
  for (const reason of ['input_rejected', 'worker_ended', 'interrupted', 'sdk_failed', 'wake_failed', 'approval_policy_mismatch', 'brand_new_code', 'mystery', '429']) {
    const said = refusalWords({ ok: true, value: { status: 'rejected', reason } }, 'Codex');
    assert.match(said, /。.*[再重].*。$|，请再/, reason); assert.ok(!said.includes(reason) && !/[{}]|^未送达$/.test(said), said);
  }
  const view = card(t, 'why-3', { answer: async () => ({ ok: false, error: 'brand_new_code' }) });
  await view.send('hello'); assert.deepEqual(view.why(), [`${LIST}Claude Code 没有说明原因，请再发一次。`]);
});

test('the full sentence of a failed start stays beside a general reason in the list, is said once when both are the same, and an unsaid reason points to it', async t => {
  for (const [reason, listed, line] of [['codex_start_failed', 'Codex 没能启动', [FULL]], [FULL, FULL, []], ['brand_new_code', '原因见上方提示。', [FULL]]]) {
    const view = card(t, `start-${reason}`, { answer: async () => {
      view.main.publish('error', { code: 'codex_start_failed', message: FULL, retryable: true, willRetry: false, stage: 'startup' });
      return { ok: true, value: { status: 'rejected', reason } };
    } });
    await view.send('hello'); assert.deepEqual([view.why(), view.alerts()], [[LIST + listed], line], reason);
  }
});

test('a refused message drawn as a card says why too', t => {
  const view = card(t, 'card-1');
  view.main.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'old', clientMessageId: 'm1', unsent: true } }, { itemId: 'm1' });
  view.receipt('m1', 'rejected', FULL); view.reload();
  assert.deepEqual(view.cards(), [`未送达：${FULL}`]);
});

test('a turn that failed says why in words, never as a code, and one without words is told with what to do', async t => {
  const NONE = 'Claude Code 这一轮没有完成，也没有说明原因。请再试一次。';
  for (const [said, line] of [[{ error: 'rpc_rejected' }, NONE], [{ error: 'write_failed' }, '和 Claude Code 的连接断开了。'], [{}, NONE], [{ message: 'rpc_rejected', error: FULL }, FULL]]) {
    const view = card(t, `turn-${JSON.stringify(said)}`);
    view.begin('u1'); view.ask('u1'); view.end('failed', said);
    assert.deepEqual(view.alerts(), [line]); assert.ok(view.retry().result.failure === line);
    view.say('half'); assert.deepEqual([view.alerts(), view.retry().result.facts.message], [[], line], 'under a reply it is said by the result');
  }
  const view = card(t, 'turn-stop'); view.begin('u1'); view.main.publish('session.state', { state: 'running', reason: null });
  view.nodes().find(node => node.props['aria-label'] === '中断（Esc）').props.onClick(); await settle();
  assert.ok(!view.nodes().some(node => node.props.className === 'form-error native-error' && /_/.test(node.props.children)));
});

test('a turn that failed before any reply can be tried again, once', async t => {
  const view = card(t, 'retry-1');
  view.begin('u1'); view.ask('u1'); view.receipt('u1', 'consumed'); view.end('failed', { message: FULL });
  assert.deepEqual(view.alerts(), [FULL]);
  view.retry().onRetry(); await settle();
  assert.deepEqual([view.sends.map(send => send[3]), view.retry()], [['u1'], undefined], 'the button goes with the click');
});

test('no retry where the message came back or may have arrived, nor of the answered message before it, also after a reload', async t => {
  for (const status of ['rejected', 'unknown']) {
    const view = card(t, `back-${status}`, { agent: 'agy', transport: 'agy-acp' });
    view.begin('u1'); view.ask('u1', 'turn-u1:input'); view.receipt('u1', 'consumed'); view.say('done'); view.end('completed');
    const id = await view.send('next'); view.begin(id); view.ask(id, `turn-${id}:input`); view.receipt(id, status, status === 'rejected' && FULL); view.end('failed', { message: FULL });
    assert.deepEqual([view.retry(), view.alerts()], [undefined, [FULL]], status);
    view.reload(); assert.deepEqual([view.retry(), view.alerts()], [undefined, [FULL]], `${status}, after a reload`);
  }
});

test('a snapshot gives the reason back, and the words of a session’s own reasons are as they were', () => {
  const main = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 's', runtimeSessionId: 's' }, () => {});
  main.publish('input.receipt', { clientMessageId: 'm1', status: 'rejected', reason: FULL });
  assert.equal(fromSnapshot(main.snapshot({})).reasons.m1, FULL); assert.equal(reasonWords('something_new'), null);
});

// Pictures are read when the test lets them be: the first one waiting, readable or not.
function heldReader(t) {
  const held = [];
  stubGlobals(t, { FileReader: class { readAsDataURL(file) { held.push(good => { this.result = `data:${file.type};base64,AAAA`; if (good) this.onload(); else this.onerror(); }); } } });
  return async (good = true) => { held.shift()(good); await settle(); };
}
const READING = '正在读取图片，读完后自动发送。', AFTER = '等前一条消息发出后自动发送。', UNREADABLE = '无法读取这张图片。';

test('a message whose picture is still being read says so, and those sent after it wait and go after it, in order', async t => {
  const view = card(t, 'read-1'), read = heldReader(t);
  view.paste('image/png'); await settle(); await view.send('first').catch(() => {}); await view.send('second').catch(() => {}); await view.send('third').catch(() => {});
  const unsent = view.unsent();
  assert.deepEqual([view.sends.length, unsent.map(([words]) => words)], [0, ['first', 'second', 'third']]);
  assert.deepEqual(unsent.map(said => [said.includes(READING), said.includes(AFTER)]), [[true, false], [false, true], [false, true]]);
  await read();
  assert.deepEqual([view.sends.map(([, , , text, images]) => [text, images?.length]), view.unsent()], [[['first', 1], ['second', undefined], ['third', undefined]], []]);
  await view.send('fourth'); assert.equal(view.sends.length, 4, 'nothing waits any more');
});

test('a picture that cannot be read keeps its message unsent with the reason on it, also back in the box, and the next message is held behind it', async t => {
  const view = card(t, 'read-2'), read = heldReader(t);
  view.paste('image/png'); await settle(); await view.send('first').catch(() => {}); await view.send('second').catch(() => {});
  await read(false);
  const [first, ...more] = view.unsent();
  assert.deepEqual([view.sends.map(send => send[3]), more, view.alerts()], [[], [['second', '前一条消息没有发出，这条也没有发送。请取回后再发。', '取回']], []]);
  assert.ok(first.includes('first') && first.includes(UNREADABLE) && !first.includes(READING), first.join());
  const alerts = () => view.nodes().filter(node => node.props.role === 'alert').map(node => node.props.children);
  view.takeBack(0); assert.deepEqual([view.box().value, alerts()], ['first', [UNREADABLE]]);
  view.box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await settle();
  assert.deepEqual([view.sends.at(-1)[3], alerts()], ['first', []]);
});

test('a message taken back while its picture is read is not sent by itself, and sent again with other words it goes once, with those', async t => {
  const view = card(t, 'read-3'), read = heldReader(t);
  view.paste('image/png'); await settle(); await view.send('first').catch(() => {}); view.takeBack(0);
  await view.send('changed').catch(() => {}); await read();
  assert.deepEqual([view.sends.map(([, , , text, images]) => [text, images?.length]), view.unsent()], [[['changed', 1]], []]);
  view.paste('image/png'); await settle(); await view.send('kept').catch(() => {}); view.takeBack(0); await read();
  assert.deepEqual([view.sends.length, view.box().value], [1, 'kept']);
});

test('a message main had as delivered and then cannot tell the fate of warns that sending it again may repeat it, until it is read', async t => {
  const view = card(t, 'doubt-1', { answer: async () => ({ ok: true, value: { status: 'delivered' } }) }), id = await view.send('hello');
  assert.deepEqual(view.unsent(), []);
  view.receipt(id, 'unknown');
  assert.match(view.unsent()[0].join(), /hello.*送达状态未知，重发可能重复/);
  view.receipt(id, 'consumed'); assert.deepEqual(view.unsent(), []);
});

test('a refused message replayed without its pictures says how many are gone, stays so as a draft, and an empty one or one of a closed session cannot be sent', async t => {
  const view = card(t, 'gone-1'), { PendingPromptEntries } = pending(t);
  const lost = (id, text) => { view.main.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text, clientMessageId: id, unsent: true, images: [], imagesOmitted: true, missingImages: 2 } }, { itemId: id });
    view.receipt(id, 'rejected', FULL); };
  lost('m1', 'look'); lost('m2', '');
  const shown = () => view.pending().map(props => { const all = elements(PendingPromptEntries(props));
    return [all.some(node => node.props.children === '原来的 2 张图片没有保留，请重新附图'), all.find(node => node.props.children === '重新发送').props.disabled]; });
  assert.deepEqual(shown(), [[true, false], [true, true]]);
  const [first, second] = view.pending();
  second.onResend(second.prompts[0]); await settle(); assert.equal(view.sends.length, 0);
  view.main.publish('session.state', { state: 'closed', reason: null }); view.nodes();
  assert.deepEqual(shown(), [[true, true], [true, true]]);
  first.onResend(first.prompts[0]); await settle(); assert.equal(view.sends.length, 0);
  const drafts = real('src/features/native-session/draft-handoff.ts');
  assert.equal(drafts.asDraft({ clientMessageId: 'm1', text: 'look', missing: 2 }).missing, 2);
  const { undelivered, rooms } = drafts.carriable(drafts.forMain('gone-2', drafts.draftsOf('gone-2'), [{ clientMessageId: 'm1', text: 'look', missing: 2 }, { clientMessageId: 'm3', text: 'whole' }]));
  assert.deepEqual([undelivered, rooms.map(({ key, missingImages }) => [key, missingImages])], [[{ clientMessageId: 'm3', text: 'whole' }], [['m1', 2]]]);
});
// The pending messages as the reading view draws them.
function pending(t) {
  const harness = hookHarness('src/features/reading/PendingPromptEntries.tsx', { ...icons, './i18n': words, './Timeline': { TimelineStep: none }, './Markdown': { Markdown: none },
    './UserAvatar': { UserAvatar: none }, './file-popup': {}, './pasted-pictures': {}, './message-quote': {}, './time': {} });
  t.after(() => harness.dispose());
  return harness.load('src/features/reading/PendingPromptEntries.tsx');
}

test('a lead that did not start says the cause main knows, also where only its conversation never shows', async t => {
  const box = (error, answer, shows = true) => {
    const id = `lead-${error}-${answer}`, nativeSession = { resume: async () => answer ? { ok: false, error: answer } : { ok: true, value: { runtimeSessionId: 'rs1' } } };
    stubGlobals(t, { window: { dispatchEvent() {}, agentrix: { nativeSession, routingSeats: async () => ({}), onRouting: () => none,
      getState: async () => ({ ok: true, value: { projects: [{ id: 'p', terminals: [{ id, sessionId: null, status: 'stopped' }] }] } }) } } }, () => harness.dispose());
    const harness = hookHarness('src/features/terminal/LeadStart.tsx', { ...icons, './i18n': words, './native-store.ts': { refreshNativeSession: async () => shows }, './feed-parts': {}, './UserAvatar': {},
      './voice-input': { dictateInto: () => () => {} }, './VoiceButton': { VoiceButton: () => null },
      './RoomHistory': {}, './routing-store.ts': { followSeats: (_project, _terminal, told) => { told({ lead: 'orchestrator', effective: { orchestrator: { model: 'opus' } } }); return none; } },
      './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (_box, hints) => hints[0] }, './cli-names': { cliNames: none }, './composer-text.ts': { PlacedWords: ({ children }) => children } });
    const agents = { claude: { installed: true }, codex: { installed: true }, agy: { installed: true } };
    return (armed, later = error) => elements(harness.render('LeadStart', { terminalId: id, projectId: 'p', agents, armed, error: later, onAction: async promise => (await promise).value, onNewTerminal() {} }).result)
      .find(node => node.props.className === 'lead-start-notice')?.props.children;
  };
  const started = async (...args) => { const draw = box(...args); draw(true); await settle(); return draw(true); };
  assert.equal(await started(null, 'rpc_timeout'), '等待超时');
  assert.equal(await started(null, 'codex_start_failed'), 'Codex 没能启动');
  assert.equal(await started(null, 'brand_new_code'), '没有启动成功。');
  assert.equal(await started(null, null, false), '没有启动成功。');
  const draw = box(null, 'x', true); draw(false); assert.equal(draw(false, 'process_exited'), '后台程序意外退出');
  const gone = box(null, '', false); gone(true); await settle(); assert.equal(gone(true, 'process_exited'), '后台程序意外退出');
});

// The room's part of a send is in failure-reasons-room-page.test.cjs; here is what the view makes of main's answer and what the unsent list says.
const some = (seat, name, runId) => ({ seat, name, running: [], ...(runId && { copy: { runId, of: seat, title: runId } }) });
const told = (target, status, reason) => ({ target, runId: null, status, reason });
async function sendTo(view, terminalId, ...targets) { store.writeBox(terminalId, { targets }); return view.send('look').catch(() => {}); }

test('of two copies of one seat the one that refused is the one with a draft, and a run nobody knows is settled by its own word', async t => {
  const view = card(t, 'copies-1', { members: [told({ runId: 'c1' }, 'delivered'), told({ runId: 'c2' }, 'failed', '满了。')] });
  await sendTo(view, 'copies-1', some('dev', '开发', 'c1'), some('dev', '开发', 'c2'));
  assert.deepEqual([store.draftsOf('copies-1').unsent.map(({ why }) => why), view.why()], [[{ 'run:c2': '满了。' }], ['开发 未送达：满了。']]);
  const lost = card(t, 'copies-2', { members: [told({ runId: 'nobody' }, 'failed', '找不到。')] });
  await sendTo(lost, 'copies-2', some('', '', 'nobody'));
  assert.deepEqual(lost.why(), ['未送达：找不到。']);
});

test('the unsent list says why nobody can tell, only where main does, and why a draft for nobody known was refused', async t => {
  const view = card(t, 'unsure-1', { members: [told({ seat: 'dev' }, 'unknown', '服务器没有及时回应。'), told({ seat: 'docs' }, 'unknown')] });
  await sendTo(view, 'unsure-1', some('dev', '开发'), some('docs', '文档'));
  assert.deepEqual(view.why(), ['开发 送达状态未知：服务器没有及时回应。']); assert.match(view.unsent()[0].join(), /重发可能重复/);
  const stray = card(t, 'stray-1');
  store.bringBack({ terminalId: 'stray-1', messageId: 'm1', text: 'x', quote: null, missing: 0, refused: [{ person: 'run:gone', member: null, reason: '满了。' }] });
  assert.deepEqual(stray.why(), ['未送达：满了。 · 无法确认原来的收件人，请重新选择']);
});

test('the view tells the room which messages the lead refused, so what the members got of them stays shown', async t => {
  const view = card(t, 'alone-1', { members: [told({ seat: 'dev' }, 'waiting', '角色离线')], answer: async () => ({ ok: false, error: FULL }) });
  await sendTo(view, 'alone-1', { ...some('lead', '总指挥'), lead: true }, some('dev', '开发'));
  const { alone } = view.nodes().find(node => node.props.onInserts).props.resend, [{ messageId }] = rooms.roomSent('alone-1');
  assert.deepEqual([[...alone], view.why()], [[messageId], [LIST + FULL]]);
});

test('an entry that came back is its words and its reason: whom it was for is said only of members', async t => {
  const view = card(t, 'compact-1', { answer: async () => ({ ok: false, error: '正忙' }) });
  await view.send('hello'); await view.send('again');
  const entry = said => ['取回', `${LIST}正忙`, said].sort();
  assert.deepEqual(view.unsent().map(texts => texts.sort()), [entry('hello'), entry('again')]);
  store.setAside('compact-1', [{ ...store.blankDraft(), text: 'both', targets: [{ seat: 'lead', name: '总指挥', lead: true }, { seat: 'tester', name: '测试' }] }]);
  assert.ok(view.unsent()[2].includes('发给 总指挥、测试'));
});

// A pane without a conversation over the real drafts and first message; read: its seat is known and nothing is installed that could start.
const first = require('../src/shared/first-message.ts');
async function pane(t, terminalId, props = {}) {
  const calls = [], bridge = { resume: async (...args) => { calls.push(args); return { ok: false, error: 'claude_login_required' }; } };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge, routingSeats: async () => ({ lead: 'l', effective: { l: { model: 'opus' } } }), onRouting: () => none,
    getState: async () => ({ ok: true, value: { projects: [{ id: 'p1', terminals: [{ id: terminalId, status: 'stopped' }] }] } }) } }) }, () => harness.dispose());
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', { ...icons, './i18n': words, './cli-names': { cliNames: none }, './UserAvatar': {}, './RoomHistory': {},
    './voice-input': { dictateInto: () => () => {} }, './VoiceButton': { VoiceButton: () => null },
    './native-store.ts': { refreshNativeSession: async () => true }, './useFittingHint': { fullHintProps: () => ({}), useFittingHint: none },
    './feed-parts': { withQuote: pure('src/features/reading/message-quote.ts').withQuote, memberLabel: target => target.name, markedWords: text => text,
      missedWords: missed => missed.map(({ name, reason }) => `${name} 未送达：${reason}`).join('；') } });
  const all = { terminalId, projectId: 'p1', agents: { claude: { installed: true } }, armed: false, split: true,
    onAction: async result => (await result).value, onNewTerminal() {}, onExpand: () => calls.push('expanded'), ...props };
  const nodes = () => elements(harness.render('LeadStart', all).result), box = () => nodes().find(node => node.type === 'textarea').props;
  nodes(); await settle();
  return { calls, nodes, box, rows: () => nodes().filter(node => node.type === 'li').map(node => elements(node).flatMap(({ props: { children } }) => typeof children === 'string' ? children : [])),
    take: index => { nodes().filter(node => node.props.children === '取回')[index].props.onClick(); nodes(); }, type: value => { box().onChange({ target: { value } }); nodes(); },
    enter: async () => { box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); nodes(); await settle(); nodes(); } };
}
const back = (text, more) => ({ ...store.blankDraft(), text, why: { '': '' }, ...more });

test('a card not started lists what came back as an open one does; 取回 brings one into its box, and what is typed or sent there leaves the others', async t => {
  store.setAside('pane-1', [back('one', { why: { '': 'claude_login_required' }, quote: { who: '前端', excerpt: 'the plan' } }), back('two'), back('three', { images: ['data:image/png;base64,AAAA'] })]);
  const view = await pane(t, 'pane-1'), names = () => view.rows().map(texts => ['one', 'two', 'three', 'typed'].find(word => texts.includes(word)));
  assert.deepEqual(names(), ['one', 'two', 'three']);
  assert.ok(view.rows()[0].some(text => text.startsWith('Claude Code 未送达：')) && !view.rows().flat().some(text => /_/.test(text)));
  view.type('typed'); view.take(0);
  assert.deepEqual([view.box().value, names()], ['> **前端**：\n> the plan\n\none', ['two', 'three', 'typed']]);
  assert.deepEqual([view.nodes().filter(node => node.props.children === '取回').map(node => node.props.disabled), view.rows()[1].includes('对话开始后可以取回')], [[false, false, false], false]);
  view.type('changed'); await view.enter();
  assert.deepEqual([view.box().value || first.heldFirstMessage('pane-1')?.text, names(), view.calls.includes('expanded')], ['changed', ['two', 'three', 'typed'], false]);
});

test('a picture or member in the box stays there for the conversation, and one that came back is listed instead', async t => {
  store.writeBox('pane-2', { text: 'for later', quote: { who: '前端', excerpt: 'the plan' } });
  const view = await pane(t, 'pane-2');
  assert.deepEqual([view.box().value, view.rows(), store.draftsOf('pane-2').box.text], ['', [], 'for later']);
  store.setAside('pane-3', [back('lost', { nobody: true })]); store.takeUnsent('pane-3', store.draftsOf('pane-3').unsent[0].id);
  const other = await pane(t, 'pane-3');
  assert.deepEqual([other.box().value, other.rows().length], ['', 1]);
});

test('a bare code is told by no bar where the pane had a session, and a command refused with one is told in words', async t => {
  const { nativeTells } = real('src/features/native-session/native-store.ts'), entry = { model: emptyModel(), dismissed: 'rs1' };
  assert.deepEqual([nativeTells(entry, 'claude_login_required'), nativeTells(entry, '一句话'), nativeTells(undefined, 'claude_login_required')], [true, false, false]);
  const told = [], nativeSession = { newConversation: async () => ({ ok: false, error: 'claude_login_required' }) };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { nativeSession } }) }, () => harness.dispose());
  const harness = hookHarness('src/features/native-session/useComposerActions.ts', { './i18n': words, 
    ...Object.fromEntries(['native-composer', 'panel-read'].map(name => [`./${name}.ts`, real(`src/features/native-session/${name}.ts`)])) });
  const { run } = harness.render('useComposerActions', { terminalId: 'bar-1', sessionId: 's', projectId: 'p1', agent: 'claude', clear() {}, restore: (_words, _here, message) => told.push(message),
    onError: message => { if (message) told.push(message); } }).result;
  await run({ kind: 'new' }, '/clear');
  assert.ok(told.length === 2 && told.every(message => /登录/.test(message) && !/_/.test(message)), String(told));
});

test('the name of who did not get it has its place in the sentence', () => {
  const english = { ...words, t: (text, values) => words.t({ '{name} 未送达：{reason}': 'Not delivered to {name}: {reason}', '{name} 送达状态未知': 'Delivery to {name} unknown' }[text] ?? text, values) };
  const { missedWords } = rendererLoader({ ...icons, './i18n': english, './Markdown': {}, './UserAvatar': {}, './ImageLightbox': {} }, REAL)('src/features/reading/PendingPromptEntries.tsx');
  assert.equal(missedWords([{ name: 'Claude Code', status: 'failed', reason: 'busy' }, { name: 'Tester', status: 'unknown' }]), 'Not delivered to Claude Code: busy；Delivery to Tester unknown');
});

test('with team mode off a kept message stays for its member, and the team is read again once the mode is on', async t => {
  let mode = false, reads = 0;
  const view = card(t, 'mode-1', { team: async () => { reads++; return mode ? [some('lead', '总指挥'), some('tester', '测试')] : []; }, lead: () => mode ? '总指挥' : null });
  store.setAside('mode-1', [{ ...store.blankDraft(), text: 'for them', targets: [some('dev', '开发')], unchecked: true, kept: true }]);
  view.nodes(); await settle();
  assert.ok(view.unsent()[0].includes('发给 开发')); assert.deepEqual([reads, view.why()], [1, []]);
  mode = true; view.nodes(); await settle();
  assert.deepEqual([reads, view.why()], [2, ['开发 已不在团队里，请重新选择收件人']]);
});

test('a round whose pictures were not kept is not tried again without them: no 重试, the reason stands there, and nothing is sent', async t => {
  for (const text of ['what is in this picture?', '']) {
    const view = card(t, `omitted-${!!text}`), { ResultActions } = resultCard();
    view.begin('u1'); view.main.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: 'u1', images: [], imagesOmitted: true, missingImages: 1 } }, { itemId: 'u1' });
    view.receipt('u1', 'consumed'); view.say('let me check'); view.end('interrupted'); view.reload();
    const offered = view.retry(), drawn = elements(ResultActions({ ...offered, projectId: 'p1' }));
    assert.deepEqual(drawn.filter(node => node.type === 'button').map(node => node.props['aria-label']), ['继续修改']);
    assert.equal(drawn.find(node => node.props.role === 'note').props.children, '原图没有保留，不能直接重试。请重新附上原图后再发送。');
    offered.onRetry(); await settle(); assert.deepEqual(view.sends, []);
  }
  const view = card(t, 'omitted-none'), { ResultActions } = resultCard();
  view.begin('u1'); view.ask('u1'); view.receipt('u1', 'consumed'); view.say('half'); view.end('interrupted');
  const drawn = elements(ResultActions({ ...view.retry(), projectId: 'p1' }));
  assert.deepEqual([drawn.some(node => node.props['aria-label'] === '重试'), drawn.some(node => node.props.role === 'note')], [true, false]);
});
const resultCard = () => rendererLoader({ ...icons, './i18n': words, '../files/file-popup': {}, './Timeline': {}, './PathText': {} }, REAL)('src/features/reading/ResultCard.tsx');

test('a member’s quote of a message the lead got as well leads to the lead’s bubble; any other quote keeps its own id', async t => {
  const view = card(t, 'quote-1', { members: [told({ seat: 'dev' }, 'delivered')], answer: async () => ({ ok: true, value: { status: 'consumed' } }) });
  await sendTo(view, 'quote-1', { ...some('lead', '总指挥'), lead: true }, some('dev', '开发'));
  const [{ messageId, lead }] = rooms.roomSent('quote-1'), clicked = id => {
    const ask = { dataset: { ask: id } };
    view.nodes().find(node => node.props.className === 'reading-scroll').props.onClickCapture({ target: { closest: () => ask } });
    return ask.dataset.ask;
  };
  assert.equal(clicked(messageId), messageId, 'no bubble yet');
  view.ask(lead, 'turn-1:input'); view.nodes();
  assert.deepEqual([messageId, `seg-1:room:${messageId}`, 'turn-1:input', 'another'].map(clicked), ['turn-1:input', 'turn-1:input', 'turn-1:input', 'another']);
});
