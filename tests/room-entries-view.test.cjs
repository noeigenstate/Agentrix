const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// The room's live voices in the current conversation: the lead's dispatches (one line each), a role's question, its handback and its answer to the
// owner, and the roles' talk folded to one line; one run is one item that updates in place, each role holds at most one item in progress, and no
// tool step enters. Main's `room:entries` packets (electron/app/room-entries.cjs) are stood in for here.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
let team = { names: new Map(), conductor: false, lead: null };
const opened = [];
const load = rendererLoader({
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
  './subagent-splits': { openSplit: (terminalId, callId) => opened.push([terminalId, callId]) },
  './useNow': { useNow: () => at(10) },
}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts');
const live = load('src/features/room/room-live.ts');
const view = load('src/features/room/RoomLive.tsx');
const { ConversationDecorations, ConversationFeed } = load('src/features/reading/ConversationFeed.tsx');
const root = path.join(__dirname, '..');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');

before(() => i18n.applyLanguage('zh'));

const names = new Map([['lead', { name: '总指挥', custom: false }], ['frontend', { name: '前端', custom: false }], ['backend', { name: '后端', custom: false }]]);
team = { names, conductor: true, lead: 'lead' };
const at = minute => new Date(2026, 10, 30, 22, minute).getTime();
const leadSpeaker = { kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent: 'claude', model: 'claude-opus-5-5', modelVerified: true, runId: null };
const role = (seat, runId, agent = 'codex', model = 'gpt-6.2-sol') => ({ kind: 'agent', role: 'role', seatId: seat, seatName: seat, agent, model, modelVerified: true, runId });
const entry = (id, minute, speaker, block, extra = {}) => ({ id, roomId: 'pane', segmentId: 's', turnId: null, at: minute === null ? null : at(minute), speaker,
  provenance: 'runtime_event', blocks: [block], ...extra });
const dispatch = (runId, seat, state, minute = 1, patch = {}) => entry(`s:room:dispatch:${runId}`, minute, leadSpeaker,
  { kind: 'dispatch', runId, seat, title: `${seat} 的任务`, state, readOnly: false, startedAt: at(minute), endedAt: null, ...patch });
const question = (runId, seat, minute, awaiting = 'owner') => entry(`s:room:question:${runId}:${minute}`, minute, role(seat, runId),
  { kind: 'role-question', runId, text: '用哪种颜色？', awaiting });
const handback = (runId, seat, minute, summary = '已完成按钮。') => entry(`s:room:handback:${runId}`, minute, role(seat, runId),
  { kind: 'handback', runId, summary, changedFiles: 3, checks: { passed: 5, failed: 1 }, needsDecision: 0 });
const talk = (id, from, to, minute, answer = null) => entry(`s:room:talk:${id}`, minute, from, { kind: 'role-talk', askId: id, from, to, question: '接口叫什么？', answer });
const fe = role('frontend', 'run-f'), be = role('backend', 'run-b');
const kinds = items => items.map(item => [item.kind, item.key]);

test('a repeated id updates the entry it names, and a packet for another pane or of the wrong shape changes nothing', () => {
  let panes = live.mergePacket(new Map(), { projectId: 'p', terminalId: 't', entries: [dispatch('run-f', 'frontend', 'running')] });
  panes = live.mergePacket(panes, { projectId: 'p', terminalId: 't', entries: [dispatch('run-f', 'frontend', 'done', 1, { endedAt: at(4) })] });
  const pane = panes.get(live.paneKey('p', 't'));
  assert.equal(pane.size, 1);
  assert.equal([...pane.values()][0].blocks[0].state, 'done');
  assert.equal(live.mergePacket(panes, { projectId: 'p', terminalId: 't', entries: [{ id: 3 }, null] }), panes, 'nothing usable, the same panes');
  assert.equal(live.mergePacket(panes, { projectId: 'p' }), panes);
});

test('one run is one item: its dispatch, question and handback update it in place, at the time of its newest part', () => {
  const asked = live.liveItems([dispatch('run-f', 'frontend', 'waiting'), question('run-f', 'frontend', 3)]);
  assert.deepEqual(kinds(asked), [['run', 'run:run-f']]);
  assert.equal(asked[0].at, at(3));
  assert.equal(asked[0].question.block.text, '用哪种颜色？');
  const back = live.liveItems([dispatch('run-f', 'frontend', 'done'), question('run-f', 'frontend', 3), handback('run-f', 'frontend', 6)]);
  assert.deepEqual(kinds(back), [['run', 'run:run-f']]);
  assert.equal(back[0].at, at(6));
  assert.equal(back[0].question, null, 'a question already answered is no longer shown');
  assert.equal(back[0].speaker.seatId, 'frontend', 'the handback speaks as the role');
  const answered = live.liveItems([dispatch('run-f', 'frontend', 'running'), question('run-f', 'frontend', 3)]);
  assert.equal(answered[0].question, null, 'back at work: the question was answered');
  const started = live.liveItems([question('run-o', 'frontend', 2)]);
  assert.equal(started[0].question.block.text, '用哪种颜色？', 'a run the owner started has no dispatch line but its question shows');
});

test('runs in parallel: each role holds at most one item in progress, the one waiting on the owner first; finished runs keep their own; the newest in progress is the card’s', () => {
  const items = live.liveItems([dispatch('run-f1', 'frontend', 'running', 1), dispatch('run-f2', 'frontend', 'waiting', 2), question('run-f2', 'frontend', 2),
    dispatch('run-f3', 'frontend', 'running', 4), dispatch('run-b', 'backend', 'running', 3), dispatch('run-f0', 'frontend', 'done', 0), handback('run-f0', 'frontend', 1)]);
  assert.deepEqual(kinds(items), [['run', 'run:run-f0'], ['run', 'run:run-f2'], ['run', 'run:run-b']]);
  assert.equal(items[1].others, 2, 'the frontend’s other runs in progress are counted on its one item');
  assert.deepEqual(items.map(item => item.current), [false, false, true], 'the newest item in progress is the one a small card shows');
});

test('the roles’ talk folds into one line per pair in a row, and an owner-reply carries the quote of what it answers', () => {
  const owner = entry('s:room:m1', 5, { kind: 'owner' }, { kind: 'text', text: '@前端 按钮用什么颜色？' }, { targets: [{ seat: 'frontend' }] });
  const reply = entry('s:room:reply:r1', 6, fe, { kind: 'text', text: '用主色。' }, { replyTo: { entryId: 's:room:m1', excerpt: '@前端 按钮用什么颜色？' } });
  const items = live.liveItems([talk('a1', fe, be, 1, '叫 room.send'), talk('a2', fe, be, 2), talk('a3', be, fe, 3), owner, reply,
    entry('tools', 7, fe, { kind: 'tool-group', entries: [{ kind: 'command', label: 'Bash', status: 'done', detail: '', output: 'x' }] }),
    entry('lead-words', 8, leadSpeaker, { kind: 'text', text: 'the lead’s own words are its conversation’s' })]);
  assert.deepEqual(kinds(items), [['talk', 'talk:a1'], ['talk', 'talk:a3'], ['say', 's:room:m1'], ['say', 's:room:reply:r1']]);
  assert.equal(items[0].talks.length, 2);
  assert.deepEqual(items[3].replyTo, { entryId: 's:room:m1', excerpt: '@前端 按钮用什么颜色？', at: at(5) });
});

// The elements a hook-free piece returns, depth first, with their props.
const walk = (node, found = []) => {
  if (Array.isArray(node)) { node.forEach(child => walk(child, found)); return found; }
  if (!node || typeof node !== 'object') return found;
  found.push(node);
  walk(node.props?.children, found);
  return found;
};
const html = node => renderToStaticMarkup(node);

test('the dispatch line reads "@后端 · 任务标题 · 运行中 0:42" with its state and tag, and its click opens the role’s split', () => {
  const line = (state, patch = {}) => view.DispatchLine({ block: dispatch('run-b', 'backend', state, 1, patch).blocks[0], name: '后端', now: at(1) + 42000, others: 0, terminalId: 't' });
  assert.match(html(line('running')), /@后端<\/b>.*backend 的任务.*运行中 0:42.*可写/);
  assert.match(html(line('waiting')), /等回答 0:42/);
  assert.match(html(line('done', { endedAt: at(4) })), /已交回 3:00/);
  assert.match(html(line('failed')), /失败/);
  assert.match(html(line('stopped', { readOnly: true })), /已停止.*只读/);
  opened.length = 0;
  walk(line('running')).find(node => node.type === 'button').props.onClick();
  assert.deepEqual(opened, [['t', 'dispatch:run-b']]);
});

test('a role’s question speaks as the role, plainly and with a way to answer; its handback is a few lines and the counts, whole on 展开', () => {
  const items = live.liveItems([dispatch('run-f', 'frontend', 'waiting'), question('run-f', 'frontend', 3)]);
  const asked = html(React.createElement(view.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(asked, /data-agent-brand="openai"|agent-brand/);
  assert.match(asked, /reading-step-label">前端</);
  assert.match(asked, /用哪种颜色？/);
  assert.match(asked, /去回答/);
  assert.doesNotMatch(asked, /role="dialog"|role="alertdialog"/, 'no popup');
  const lead = live.liveItems([dispatch('run-f', 'frontend', 'waiting'), question('run-f', 'frontend', 3, 'lead')]);
  assert.match(html(React.createElement(view.RoomLiveItem, { item: lead[0], projectId: 'p', terminalId: 't', onError() {} })), /等总指挥回答/);
  const long = Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 行结论`).join('\n');
  const back = live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, long)]);
  const card = html(React.createElement(view.RoomLiveItem, { item: back[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(card, /改动 3 个文件<i[^>]*>·<\/i><span class="has-failed">检查通过 5 失败 1<\/span>/, 'only the failed checks are red');
  assert.match(card, /room-handback-summary"/, 'folded to a few lines');
  assert.match(card, /展开/);
  assert.match(card, /打开分屏/);
});

test('the talk line reads "前端 问 后端 · 2 条", and an owner-reply quotes the owner above its words', () => {
  const items = live.liveItems([talk('a1', fe, be, 1, '叫 room.send'), talk('a2', fe, be, 2)]);
  const line = html(React.createElement(view.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(line, /前端 问 后端 · 2 条/);
  assert.match(line, /aria-expanded="false"/);
  assert.doesNotMatch(line, /接口叫什么/, 'folded by default');
  const reply = live.liveItems([entry('s:room:reply:r1', 6, fe, { kind: 'text', text: '用主色。' }, { replyTo: { entryId: 's:room:m1', excerpt: '按钮用什么颜色？' } })]);
  const said = html(React.createElement(view.RoomLiveItem, { item: reply[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(said, /reply-quote.*按钮用什么颜色？.*用主色。/s);
  assert.match(said, /reading-step-label">前端</);
});

// The owner's message to members keeps whom it went to, in the room's bubble as in the one sent from here; while this window holds its own bubble
// (with the receipts and pictures) the room's copy is left out, matched by main's message id, or by its words before main answered.
test('the owner’s message to a role says whom it went to (→ 前端), and the bubble sent from here is drawn in place of the room’s copy', () => {
  const owner = entry('s:room:m1', 5, { kind: 'owner' }, { kind: 'text', text: '> 上一句\n\n按钮用什么颜色？' },
    { targets: [{ seat: 'frontend' }, { runId: 'run-b' }, { runId: 'run-x' }] });
  owner.blocks.push({ kind: 'images', items: [], omitted: true, count: 1 });
  const pictures = entry('s:room:m2', 6, { kind: 'owner' }, { kind: 'images', items: [], omitted: true, count: 2 }, { targets: [{ seat: 'backend' }] });
  const items = live.liveItems([dispatch('run-b', 'backend', 'running'), owner, pictures]), say = items.filter(item => item.kind === 'say');
  assert.deepEqual(say.map(item => [item.key, item.to, item.imagesOmitted]), [['s:room:m1', ['frontend', 'backend', null], true], ['s:room:m2', ['backend'], true]],
    'a run is named by its seat; pictures alone still say something');
  const bubble = html(React.createElement(view.RoomLiveItem, { item: say[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(bubble, /reading-room-to">→ 前端、后端、角色<\/small>.*reading-user-quote.*上一句.*按钮用什么颜色？/s);
  assert.match(bubble, /图片已省略，文字仍然保留。/);
  const keys = sent => live.withoutSent(items, sent).map(item => item.key);
  assert.deepEqual(keys([{ messageId: 'm1', text: 'x' }]).filter(key => key.startsWith('s:room:m')), ['s:room:m2'], 'main’s record id is the message’s');
  assert.deepEqual(keys([{ messageId: null, text: '> 上一句\n\n按钮用什么颜色？' }]).filter(key => key.startsWith('s:room:m')), ['s:room:m2'], 'before main answered, by its words');
  assert.equal(keys([]).length, items.length);
  const reply = entry('s:room:reply:r1', 7, fe, { kind: 'text', text: '按钮用什么颜色？' });
  assert.deepEqual(live.withoutSent(live.liveItems([reply]), [{ messageId: null, text: '按钮用什么颜色？' }]).map(item => item.key), ['s:room:reply:r1'], 'a role’s words are never the owner’s');
});

const feedEntries = [
  { id: 'u1', at: at(0), role: 'user', text: '做一个按钮', sender: { kind: 'owner' } },
  { id: 'a1', at: at(1), role: 'assistant', text: '我派前端去做。', model: 'claude-opus-5-5' },
  { id: 'tool', at: at(1), role: 'tool', tool: { kind: 'mcp', tool: 'mcp__agentrix_role__start_role', target: 'frontend', done: true, failed: false, output: '{"run_id":"run-f"}' } },
  { id: 'u2', at: at(5), role: 'user', text: '进展如何？', sender: { kind: 'owner' } },
  { id: 'a2', at: at(6), role: 'assistant', text: '还在做。', model: 'claude-opus-5-5' },
];
const decorations = { start: 0, status: null, running: false, anchor: 'a2', beforeResult: null, afterResult: null };
const feed = inserts => renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: decorations },
  React.createElement(ConversationFeed, { entries: feedEntries, agent: 'claude', projectId: 'p', live: false, onError() {}, inserts },
    React.createElement('p', { className: 'after-feed' }, 'pending'))));
const marker = (key, minute) => ({ key, at: minute === null ? null : at(minute), node: React.createElement('p', { className: 'inserted' }, key) });

test('the conversation takes the room’s items between its turns by time, before what follows the feed; the latest round and its result stay the owner’s and the lead’s', () => {
  const plain = feed(undefined), mixed = feed([marker('late', 7), marker('dispatch', 2), marker('unknown', null)]);
  const order = [...mixed.matchAll(/做一个按钮|我派前端去做|>dispatch<|进展如何|还在做|>late<|>unknown<|pending/g)].map(match => match[0]);
  assert.deepEqual(order, ['做一个按钮', '我派前端去做', '>dispatch<', '进展如何', '还在做', '>late<', '>unknown<', 'pending']);
  assert.equal((mixed.match(/is-latest/g) ?? []).length, (plain.match(/is-latest/g) ?? []).length, 'the latest round is the same');
  assert.doesNotMatch(mixed, /start_role|run_id|reading-tools/, 'the role call is no tool step in the main conversation');
  const earlier = renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: { start: 3, status: null, running: false, beforeResult: null, afterResult: null } },
    React.createElement(ConversationFeed, { entries: feedEntries, agent: 'claude', projectId: 'p', live: false, onError() {}, inserts: [marker('older', 2), marker('newer', 7)] })));
  assert.doesNotMatch(earlier, />older</, 'an item older than the shown part waits with the earlier pages');
  assert.match(earlier, />newer</);
});

test('an entry the history above the switch line draws is left to it: the live items never draw it a second time', () => {
  const React = require('react'), pushed = [];
  globalThis.window = { agentrix: { room: { onEntries: listener => { pushed.push(listener); return () => {}; } } } };
  const hooks = { ...React, useEffect: run => run(), useMemo: make => make(), useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
  const scoped = rendererLoader({ react: hooks }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const { useRoomLive } = scoped('src/features/room/useRoomLive.ts'), shown = scoped('src/features/room/room-shown.ts');
  try {
    const said = entry('s:room:m1', 2, role('frontend', 'run-f'), { kind: 'text', text: '按钮已改好。' });
    useRoomLive('p', 't');
    pushed[0]({ projectId: 'p', terminalId: 't', entries: [dispatch('run-f', 'frontend', 'done', 1), said] });
    assert.deepEqual(kinds(useRoomLive('p', 't')), [['run', 'run:run-f'], ['say', 's:room:m1']]);
    shown.showInHistory('p', 't', ['m1']);
    assert.deepEqual(kinds(useRoomLive('p', 't')), [['run', 'run:run-f']], 'the history draws the words; the dispatch line stays live');
    assert.equal(shown.roomKey('seg:room:m1'), shown.roomKey('m1'), 'a record and its message are the same entry');
  } finally { delete globalThis.window; }
});

test('a small card shows only the newest item in progress, and nothing of the room expands a project or raises a notice', () => {
  assertRule(readCss('src/features/room/room-live.css'), '.project-panel:not(.is-focused) .room-live:not(.is-current)', { display: 'none' });
  for (const file of ['room-live.ts', 'RoomLive.tsx', 'useRoomLive.ts']) {
    assert.doesNotMatch(source(`src/features/room/${file}`), /onExpand|expandProject|notify|Notification|completion|writeTerminal|localStorage|sessionStorage/, file);
  }
});
