// Four faults of a conversation: where a question left for the next turn stands, whom a message ↑ brought goes to, what a highlight across messages copies,
// and several pictures pasted at once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const model = require('../src/features/native-session/native-model.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 60; round++) await Promise.resolve(); };
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css|mjs)$)/, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match), words = { t: fill, currentLanguage: () => 'zh' };
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, addEventListener() {} };
const pure = rendererLoader({ ...icons, './i18n': words }, REAL), { splitQuote, withQuote } = pure('src/features/reading/message-quote.ts');
const { latestResult, opensRound } = pure('src/features/reading/result-round.ts'), mentions = require('../src/features/reading/room-mentions.ts');
const real = rendererLoader({ ...icons, './i18n': words, './feed-parts': { opensRound, splitQuote, ...mentions } }, REAL);

// ── 1. A question sent before the running turn has shown anything ──
const { nativeEntries } = real('src/features/native-session/native-entries.ts');
// Main's own stream: what a live window hears, and the snapshot a reopened one reads. taken: the turn whose receipt names each message (native-store.ts).
function conversation(agent, transport) {
  const live = [], stream = createEventStream({ agent, transport, projectId: 'p1', terminalId: 't1', runtimeSessionId: 'rs1' }, event => live.push(event), () => 1000 + live.length);
  const item = (kind, id, content) => stream.publish('item.upsert', { kind, status: 'completed', content: { text: id, ...content } }, { itemId: id });
  const read = (list, folded) => ({ ...folded, taken: Object.fromEntries(list.flatMap(({ type, payload, turnId }) =>
    type === 'input.receipt' && payload.status === 'consumed' ? [[payload.clientMessageId, turnId]] : [])) });
  const receipt = (id, status) => stream.publish('input.receipt', { clientMessageId: id, status });
  return { stream, receipt, say: id => item('agent-message', id), begin: id => { stream.turn(id); stream.publish('turn.started', { origin: 'user' }); },
    end: () => stream.publish('turn.completed', { status: 'completed' }), ask: (id, own = id) => { receipt(own, 'queued'); item('user-message', id, { clientMessageId: own }); },
    both: () => { const opened = stream.snapshot({}); return [read(live, model.applyEvents(model.emptyModel(), live).model), read(opened.events, model.fromSnapshot(opened))].map(each => nativeEntries(each)); } };
}
const ids = entries => entries.map(entry => entry.id), quotes = entries => latestResult(entries, { idle: true, interrupted: false }).asks.map(({ id }) => id);

test('Claude: a question left for the next turn stands right before its answer, live and reopened; one the running turn took stays where it was sent', () => {
  const c = conversation('claude', 'claude-sdk');
  c.begin('T1'); c.ask('q1'); c.ask('left'); c.ask('joined'); c.receipt('q1', 'consumed'); c.receipt('joined', 'consumed'); c.say('a1'); c.end();
  for (const entries of c.both()) assert.deepEqual(ids(entries), ['q1', 'joined', 'a1'], 'it waits for its turn');
  c.begin('T2'); c.receipt('left', 'consumed');
  for (const entries of c.both()) assert.deepEqual(ids(entries), ['q1', 'joined', 'a1', 'left'], 'its turn has shown nothing yet');
  c.say('a2'); c.end();
  for (const entries of c.both()) {
    assert.deepEqual(ids(entries), ['q1', 'joined', 'a1', 'left', 'a2']);
    assert.deepEqual([quotes(entries.slice(0, 3)), quotes(entries)], [['q1', 'joined'], ['left']], 'each answer quotes its own question');
  }
});

test('Claude: two questions left waiting go to their own turns, the first of them stopped before it said anything', () => {
  const c = conversation('claude', 'claude-sdk');
  c.begin('T1'); c.ask('q1'); c.ask('q2'); c.ask('q3'); c.receipt('q1', 'consumed'); c.say('a1'); c.end();
  c.begin('T2'); c.receipt('q2', 'consumed'); c.end(); c.begin('T3'); c.receipt('q3', 'consumed'); c.say('a3'); c.end();
  for (const entries of c.both()) assert.deepEqual(ids(entries), ['q1', 'a1', 'q2', 'q3', 'a3']);
});

test('Codex and Antigravity keep the order their items came in', () => {
  for (const [agent, transport] of [['codex', 'codex-app-server'], ['agy', 'agy-acp']]) {
    const c = conversation(agent, transport);
    c.begin('T1'); c.ask('q1', 'c1'); c.ask('q2', 'c2'); c.receipt('c1', 'consumed'); c.say('a1'); c.end(); c.begin('T2'); c.receipt('c2', 'consumed'); c.say('a2'); c.end();
    for (const entries of c.both()) assert.deepEqual(ids(entries), ['q1', 'q2', 'a1', 'a2'], agent);
  }
});

// ── 2. Whom a message ↑ brought goes to ──
const member = (seat, name) => ({ seat, name, model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription' });
const LEAD = member('orchestrator', '总指挥'), QA = member('qa', '测试'), DEV = member('developer', '开发'), TEAM = [LEAD, QA, DEV];
// The view on real hooks and drafts, with main's room and the conversation given. told: the words over the box about whom a message is for.
function sessionView(t, id, { said = [], team = TEAM } = {}) {
  const sends = [], talks = [], view = { sends, talks, team, alerts: () => view.all.filter(({ props }) => props.role === 'alert').map(({ props }) => props.children) };
  const node = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange(start, end) { node.selectionStart = start; node.selectionEnd = end; } };
  const RoomLiveSource = 'room';
  const parts = { ...mentions, turnOpen: () => false, latestResult: none, blocks: entries => entries, commandList: none, composerAria: () => ({}), missedWords: none, withQuote, splitQuote, opensRound,
    pastedPicture: pure('src/features/reading/image-input.ts').pastedPicture, useVisibleTail: () => ({ earlier: 0, hasEarlier: false }), MentionTargets: function MentionTargets() {},
    useStickToBottom: () => ({ stuck: true, unseen: 0, ready: true, toBottom() {}, holdPosition() {} }), UserImages: function UserImages() {} };
  const room = { members: async () => ({ ok: true, value: view.team }), send: async (_project, _terminal, input) => { talks.push([input.targets, input.text, !!input.withLead]);
    return { ok: true, value: { messageId: input.messageId, deliveries: input.targets.map(target => ({ target, runId: null, status: 'delivered' })) } }; } };
  const send = async (...args) => { sends.push(args[3]); return { ok: true, value: {} }; };
  stubGlobals(t, { document: { activeElement: null, getElementById: none, documentElement: { dataset: {}, lang: '' }, addEventListener() {} },
    window: Object.assign(new EventTarget(), { agentrix: { room, nativeSession: { send }, findFiles: async () => ({ ok: true, value: [] }) } }) }, () => harness.dispose());
  const own = name => real(`src/features/native-session/${name}.ts`);
  const harness = hookHarness('src/features/native-session/NativeSessionView.tsx', { ...icons, './i18n': words, 'react-dom': { flushSync: run => { run(); view.draw(); } },
    './useFittingHint': { fullHintProps: () => ({}), HIDDEN_NOTE: {}, useFittingHint: (box, hints) => hints[0] }, './action-text': { actionText: none }, './feed-parts': parts,
    './ConversationFeed': { ConversationDecorations: { Provider() {} }, ConversationFeed() {}, latestModel: none, useLeadSpeaker: () => ({ name: '总指挥', lead: '总指挥', members: ['总指挥', '测试', '开发', '设计'] }) },
    './voice-input': { dictateInto: () => none, useVoice: none, voiceBoxChanged() {} }, './VoiceButton': {}, './VoiceUndoBar': {}, './NativeRequestCard': {}, './RoomLive': { RoomLiveSource },
    './TaskLine': { TaskLine: ({ children }) => children }, './NewConversationAsk': {}, './NativePanel': {}, './NativeToast': {}, './NativeCutOff': {}, './native-billing-link.ts': {},
    './useNativeCommands.ts': { useNativeCommands: () => [] }, './mention-tokens': real('src/features/reading/mention-tokens.ts'),
    './useComposerActions.ts': { useComposerActions: () => ({ renewing: false, menu: null, panel: null, told: null, forget() {}, close() {} }) }, './SwitchNotice': { asksChoice: () => false, asksMode: () => false },
    ...Object.fromEntries(['native-entries', 'native-notices', 'native-composer', 'native-pictures', 'native-words'].flatMap(name => [[`./${name}`, own(name)], [`./${name}.ts`, own(name)]])) });
  for (const name of ['useCommandPalette', 'useComposerHistory', 'useMentions']) Object.assign(parts, harness.load(`src/features/reading/${name}.ts`));
  const at = { provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: id, runtimeSessionId: 'rs1', connectionEpoch: 'e' };
  const entry = { model: model.applyEvents(model.emptyModel(), [{ ...at, sequence: 1, type: 'session.state', payload: { state: 'idle', reason: null } },
    ...said.map(([time, text], index) => ({ ...at, sequence: index + 2, receivedAtMs: time, type: 'item.upsert', itemId: `u${index}`, payload: { kind: 'user-message', status: 'completed', content: { text } } }))]).model };
  const handoff = { locked: false, incoming: null, offer() {}, take: none };
  view.draw = () => {
    view.all = elements(harness.render('NativeSession', { terminalId: id, projectId: 'p1', entry, handoff, autoFocus: false, onError() {}, onOpenLink() {} }).result);
    view.box = view.all.find(({ type }) => type === 'textarea').props; view.box.ref.current = node;
    return [view.box.value, view.marks()?.targets.map(({ seat, copy }) => copy?.runId ?? seat) ?? []];
  };
  view.marks = () => view.all.find(({ type }) => type === parts.MentionTargets)?.props;
  view.pictures = () => view.all.find(({ type }) => type === parts.UserImages)?.props.images.length ?? 0;
  view.adding = () => view.all.find(({ type }) => type?.name === 'FileChips').props.adding.map(({ name }) => name);
  view.room = inserts => { view.all.find(({ props }) => props.onInserts).props.onInserts(inserts); view.draw(); };
  view.press = async (key, caret = 0) => { node.setSelectionRange(caret, caret); view.box.onKeyDown({ key, nativeEvent: {}, currentTarget: node, timeStamp: 1000, preventDefault() {} }); await settle(); return view.draw(); };
  view.type = value => { Object.assign(node, { value, selectionStart: value.length, selectionEnd: value.length }); view.box.onChange({ target: { value } }); return view.draw(); };
  view.draw();
  return view;
}
// The room's own items as RoomLive.tsx hands them: a message of this window, and one main recorded before.
const sentHere = (at, text, to, more) => ({ key: `s${at}`, at, node: React.createElement('div', { messages: [{ messageId: `s${at}`, at, text, to: to.map(({ name }) => name), seats: to.map(({ seat }) => seat), deliveries: [], ...more }] }) });
const recorded = (at, text, seats, more) => ({ key: `r${at}`, at, node: React.createElement('div', { item: { kind: 'say', key: `r${at}`, at, speaker: { kind: 'owner' }, text, to: seats, deliveries: [], ...more } }) });

test('↑ brings a message to the lead and a member back with both marks, and Enter sends it to both again', async t => {
  const view = sessionView(t, 'recall-both', { said: [[10, '@总指挥 @测试 看下']] });
  view.type('mine');
  assert.deepEqual(await view.press('ArrowUp'), ['看下', ['orchestrator', 'qa']]);
  await view.press('Enter');
  assert.deepEqual([view.sends, view.talks, view.draw()], [['@总指挥 @测试 看下'], [[[{ seat: 'qa' }], '看下', true]], ['mine', []]]);
});

test('↑ offers a message to members alone in its place by time, sent here or recorded before, and it goes to them alone, a chosen copy by its run', async t => {
  const view = sessionView(t, 'recall-members', { said: [[10, 'first'], [30, 'third']] });
  view.room([recorded(5, 'oldest', ['developer']), sentHere(20, withQuote('plan', 'second', '开发'), [QA]), { ...recorded(25, 'only quoted', ['qa']), key: 'refused:r25' },
    recorded(40, 'to a copy', ['developer#2'], { deliveries: [{ seat: 'developer#2', copy: { runId: 'run-2' }, status: 'delivered' }] })]);
  const walk = [];
  for (let step = 0; step < 5; step++) walk.push(await view.press('ArrowUp'));
  assert.deepEqual(walk, [['to a copy', ['run-2']], ['third', []], ['second', ['qa']], ['first', []], ['oldest', ['developer']]]);
  await view.press('Enter');
  assert.deepEqual([view.sends, view.talks], [[], [[[{ seat: 'developer' }], 'oldest', false]]]);
});

test('a member the team has no more loses its mark and is named; with nobody left the message goes to nobody, never to the lead instead', async t => {
  const view = sessionView(t, 'recall-gone', { said: [[10, '@总指挥 @设计 看下']] });
  view.room([sentHere(20, 'for design', [member('design', '设计')])]);
  assert.deepEqual(await view.press('ArrowUp'), ['for design', []]);
  assert.deepEqual(view.alerts(), ['设计 已不在团队里，请重新选择收件人']);
  await view.press('Enter'); assert.deepEqual([view.sends, view.talks], [[], []]);
  view.type('for design now'); await view.press('Enter');
  assert.deepEqual([view.sends, view.talks, view.alerts()], [[], [], ['设计 已不在团队里，请重新选择收件人']], 'changed words still wait for whom they are for');
  view.type(''); assert.deepEqual(await view.press('ArrowUp'), ['for design', []]);
  assert.deepEqual(await view.press('ArrowUp'), ['看下', ['orchestrator']]);
  assert.deepEqual(view.alerts(), ['设计 已不在团队里，不会收到这条消息']);
  await view.press('Enter'); assert.deepEqual([view.sends, view.talks], [['@总指挥 看下'], []]);
});

test('a member removed since the team was last read loses its mark before anything goes, also when Enter came first', async t => {
  const view = sessionView(t, 'recall-late', { said: [[10, '@总指挥 @测试 看下']] });
  await view.press('ArrowUp'); await view.press('ArrowDown', 2);
  view.team = [LEAD, DEV];
  view.box.onKeyDown({ key: 'ArrowUp', nativeEvent: {}, currentTarget: Object.assign(view.box.ref.current, { selectionStart: 0, selectionEnd: 0 }), timeStamp: 1, preventDefault() {} });
  assert.deepEqual(view.draw(), ['看下', ['orchestrator', 'qa']], 'as the team was last told');
  assert.deepEqual(await view.press('Enter'), ['看下', ['orchestrator']]);
  assert.deepEqual([view.sends, view.talks], [[], []], 'the owner sees whom it goes to first');
  await view.press('Enter'); assert.deepEqual([view.sends, view.talks], [['@总指挥 看下'], []]);
});

test('the draft under a message ↑ brought keeps its own marks; changing the words or the marks of that message makes it the draft', async t => {
  const id = 'recall-draft', view = sessionView(t, id, { said: [[10, 'to the lead'], [20, '@总指挥 @测试 看下']] });
  drafts.writeBox(id, { text: 'mine', targets: [DEV] }); view.draw();
  assert.deepEqual(await view.press('ArrowUp'), ['看下', ['orchestrator', 'qa']]);
  assert.deepEqual(await view.press('ArrowUp'), ['to the lead', []], 'an unmarked message is the lead’s, whatever the draft is marked for');
  await view.press('ArrowDown', 11); assert.deepEqual(await view.press('ArrowDown', 2), ['mine', ['developer']]);
  await view.press('ArrowUp'); assert.deepEqual(view.type('看下这个'), ['看下这个', ['orchestrator', 'qa']]);
  await view.press('ArrowUp'); view.marks().onRemove('orchestrator');
  assert.deepEqual(view.draw(), ['看下', ['qa']]);
  await view.press('Enter'); assert.deepEqual([view.sends, view.talks], [[], [[[{ seat: 'qa' }], '看下', false]]]);
});

// ── 3. A highlight across messages ──
// Text at places 0…, each message a stretch of it: enough of a Range for what the menu asks.
function page(...messages) {
  const text = messages.join(''), nodes = messages.map((message, index) => { const start = messages.slice(0, index).join('').length; return { start, end: start + message.length, childNodes: { length: 1 } }; });
  for (const node of nodes) node.contains = spot => spot.at >= node.start && spot.at <= node.end && spot.of === node;
  const range = (from, to) => ({ startContainer: from, endContainer: to, toString: () => text.slice(from.at, to.at), intersectsNode: node => from.at <= node.end && to.at >= node.start,
    cloneRange: () => range(from, to), setStart(node) { from = { at: node.start, of: node }; }, setEnd(node) { to = { at: node.end, of: node }; } });
  return { nodes, select: ([a, from], [b, to]) => { const start = { at: nodes[a].start + from, of: nodes[a] }, end = { at: nodes[b].start + to, of: nodes[b] };
    return { isCollapsed: false, rangeCount: 1, anchorNode: start, focusNode: end, getRangeAt: () => range(start, end), toString: () => text.slice(start.at, end.at) }; } };
}

test('a highlight across messages keeps the browser’s copy menu, by the mouse and the keyboard, on its text and on a link in it; the message’s own menu does not open', t => {
  const { nodes, select } = page('one two', 'three', 'four'), slots = [];
  let cursor = 0, selection = null;
  const hooks = { useState: initial => { const at = cursor++; slots[at] ??= { value: initial }; return [slots[at].value, value => { slots[at].value = value; }]; },
    useRef: initial => { const at = cursor++; return slots[at] ??= { current: initial }; }, useEffect() {} };
  stubGlobals(t, { window: { innerWidth: 1000, innerHeight: 800, getSelection: () => selection }, document: { body: {}, addEventListener() {} } });
  const { MessageCard } = rendererLoader({ ...icons, './i18n': words, react: { ...React, ...hooks }, './NativeToast': {}, './reply-links.ts': {}, './useStickToBottom.ts': {} }, REAL)('src/features/reading/MessageMenu.tsx');
  const opens = (index, chosen, how = 'mouse') => {
    slots.length = 0; cursor = 0; selection = chosen;
    const { props } = MessageCard({ id: 'm', className: '', text: 'whole', who: '你', quote: { disabled: null, pick() {} }, pathOf: async () => 'a.ts', onError() {}, children: 'x' });
    slots[1].current = nodes[index];
    let prevented = false;
    const self = { getBoundingClientRect: () => ({ left: 0, top: 0 }) }, event = { target: self, currentTarget: self, clientX: 5, clientY: 5, key: 'F10', shiftKey: true, preventDefault() { prevented = true; } };
    if (how === 'link') event.target = { closest: () => ({ dataset: { readingPath: 'a.ts' } }) }; else self.closest = none;
    if (how === 'key') props.onKeyDown(event); else props.onContextMenu(event);
    return [prevented, slots[0].value?.selected];
  };
  const across = select([0, 4], [1, 4]);
  assert.deepEqual([opens(0, across), opens(1, across), opens(0, across, 'key'), opens(1, across, 'link')], Array(4).fill([false, undefined]));
  assert.deepEqual(opens(2, across), [true, ''], 'a message the highlight does not reach has its own menu');
  assert.deepEqual(opens(0, select([0, 4], [0, 7])), [true, 'two'], 'words inside one message are quoted and copied as before');
  assert.deepEqual([opens(0, select([0, 4], [1, 0])), opens(1, select([0, 4], [1, 0]))], [[true, ''], [true, '']], 'one that only touches the edge of the next message reaches across nothing');
});

// ── 4. Several pictures pasted at once ──
test('pictures pasted at once are all attached up to four, the others go as files, and those that cannot be read are told by name or place', async t => {
  const reader = globalThis.FileReader;
  globalThis.FileReader = class { readAsDataURL(file) { Promise.resolve().then(() => { if (file.body === 'bad') { this.onerror(); return; } this.result = `data:${file.type};base64,${file.body}`; this.onload(); }); } };
  t.after(() => { globalThis.FileReader = reader; });
  const view = sessionView(t, 'pictures'), id = 'pictures', file = (body, name = 'image.png', type = 'image/png', size = 4) => ({ body, name, type, size });
  const paste = async (...files) => { view.box.onPaste({ clipboardData: { getData: () => '', items: files.map(each => ({ kind: 'file', type: each.type, getAsFile: () => each })) }, preventDefault() {} }); await settle(); view.draw();
    return [view.pictures(), view.adding(), ...view.alerts()]; };
  assert.deepEqual(await paste(file('A'), file('B'), file('C')), [3, []]);
  assert.deepEqual(await paste(file('D'), file('E'), file('F')), [4, ['2 个文件']]);
  drafts.writeBox(id, { images: [] });
  assert.deepEqual(await paste(file('G', 'g.gif', 'image/gif'), file('H', 'h.png'), file('I', 'i.webp', 'image/webp', 6 * 1024 * 1024), file('J', 'j.pdf', 'application/pdf'), file('K', 'k.jpg', 'image/jpeg')),
    [2, ['2 个文件', '3 个文件']], 'one that goes as a file takes no place of a picture');
  drafts.writeBox(id, { images: [] });
  const added = ['2 个文件', '3 个文件'];
  assert.deepEqual(await paste(file('bad', 'l.png'), file('M', 'm.png')), [1, added, '没有附加：l.png。无法读取这张图片。']);
  assert.deepEqual(await paste(file('bad'), file('N'), file('bad')), [2, added, '没有附加：第 1 张、第 3 张。无法读取这张图片。']);
  assert.deepEqual(await paste(file('bad')), [2, added, '无法读取这张图片。'], 'one alone needs no name');
});
