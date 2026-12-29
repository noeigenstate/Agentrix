const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// The room's live voices in the current conversation: the lead's dispatches (one line each), a role's question, its handback and its answer to the
// owner, and the roles' talk only where it calls the owner (the rest is the member windows'); one run is one item that updates in place, each role holds at most one item in progress, and no
// tool step enters. Main's `room:entries` packets (electron/app/room-entries.cjs) are stood in for here.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
let team = { names: new Map(), conductor: false, lead: null };
const stands = {
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text, to }) => React.createElement('div', { className: 'md' }, to ? `【@${to}】${text}` : text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
  './useNow': { useNow: () => at(10) },
};
const relative = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const load = rendererLoader(stands, relative);
const i18n = load('src/shared/i18n.ts');
const live = load('src/features/room/room-live.ts');
const view = load('src/features/room/RoomLive.tsx');
const { ConversationDecorations, ConversationFeed } = load('src/features/reading/ConversationFeed.tsx');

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
// A handback goes to the lead: "@总指挥" (the team's name for it) opens its words, once even when the role wrote it. Markdown draws that mark (its `to`,
// tests/member-marks.test.cjs), told here as 【…】 by the stand-in.
const toLead = '【@总指挥】';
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

test('a replacing packet stands for the pane whole: its entries alone, none clearing it; other panes keep theirs', () => {
  let panes = live.mergePacket(new Map(), { projectId: 'p', terminalId: 't', entries: [dispatch('run-f', 'frontend', 'running')] });
  panes = live.mergePacket(panes, { projectId: 'p', terminalId: 'u', entries: [dispatch('run-b', 'backend', 'running')] });
  const fresh = live.mergePacket(panes, { projectId: 'p', terminalId: 't', entries: [dispatch('run-n', 'frontend', 'running')], replace: true });
  assert.deepEqual([...fresh.get(live.paneKey('p', 't')).keys()], ['s:room:dispatch:run-n']);
  const cleared = live.mergePacket(panes, { projectId: 'p', terminalId: 't', entries: [], replace: true });
  assert.deepEqual([cleared.get(live.paneKey('p', 't')).size, cleared.get(live.paneKey('p', 'u')).size], [0, 1]);
  assert.equal(live.mergePacket(cleared, { projectId: 'p', terminalId: 't', entries: [], replace: true }), cleared, 'an empty pane cleared again is the same panes');
});

test('a new conversation forgets the pane at once: a read of the old entries still on its way adds nothing, and the next view asks again', async () => {
  const React = require('react'), pushed = [], reads = [];
  globalThis.window = Object.assign(new EventTarget(), { agentrix: { room: { onEntries: listener => { pushed.push(listener); return () => {}; },
    entries: () => { let done; const read = new Promise(resolve => { done = resolve; }); reads.push({ read, done }); return read; } } } });
  const hooks = { ...React, useEffect: run => run(), useMemo: make => make(), useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
  const scoped = rendererLoader({ react: hooks }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const { useRoomLive } = scoped('src/features/room/useRoomLive.ts');
  try {
    useRoomLive('p', 't');
    pushed[0]({ projectId: 'p', terminalId: 't', entries: [dispatch('run-f', 'frontend', 'running')] });
    assert.equal(useRoomLive('p', 't').length, 1);
    window.dispatchEvent(new CustomEvent('agentrix:new-conversation', { detail: { projectId: 'p', terminalId: 't' } }));
    reads[0].done({ ok: true, value: [dispatch('run-old', 'backend', 'running')] }); await reads[0].read;
    assert.deepEqual([useRoomLive('p', 't'), reads.length], [[], 2], 'nothing of the old conversation, and the next view asks main again');
    // A push that says another conversation began does the same to the second read, and stands for the pane whole: nothing is asked again.
    pushed[0]({ projectId: 'p', terminalId: 't', entries: [dispatch('run-n', 'frontend', 'running')], replace: true });
    reads[1].done({ ok: true, value: [dispatch('run-old', 'backend', 'running')] }); await reads[1].read;
    assert.deepEqual([kinds(useRoomLive('p', 't')), reads.length], [[['run', 'run:run-n']], 2]);
  } finally { delete globalThis.window; }
});

test('the first read and a push keep the ended run and its report whichever saw it end first', async () => {
  const React = require('react'), pushed = [], reads = [];
  globalThis.window = Object.assign(new EventTarget(), { agentrix: { room: { onEntries: listener => { pushed.push(listener); return () => {}; },
    entries: () => { let done; const read = new Promise(resolve => { done = resolve; }); reads.push({ read, done }); return read; } } } });
  const hooks = { ...React, useEffect: run => run(), useMemo: make => make(), useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
  const { useRoomLive } = rendererLoader({ react: hooks }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/room/useRoomLive.ts');
  try {
    const ended = [dispatch('run-f', 'frontend', 'done', 1, { endedAt: at(4) }), handback('run-f', 'frontend', 4)];
    useRoomLive('p', 't');
    pushed[0]({ projectId: 'p', terminalId: 't', entries: ended });
    reads[0].done({ ok: true, value: [dispatch('run-f', 'frontend', 'running'), dispatch('run-b', 'backend', 'running', 2)] }); await reads[0].read;
    const runs = useRoomLive('p', 't').map(item => [item.runId, item.dispatch.state, !!item.handback]);
    assert.deepEqual(runs, [['run-b', 'running', false], ['run-f', 'done', true]], 'the older read takes no ended run back; what it alone holds joins');
    useRoomLive('p', 'u');
    pushed[0]({ projectId: 'p', terminalId: 'u', entries: [dispatch('run-f', 'frontend', 'running')] });
    reads[1].done({ ok: true, value: ended }); await reads[1].read;
    const [run] = useRoomLive('p', 'u');
    assert.deepEqual([run.dispatch.state, run.dispatch.endedAt, !!run.handback, run.current], ['done', at(4), true, false], 'the read saw the run end after the push');
  } finally { delete globalThis.window; }
});

test('the first read and a push keep the later times, both receipts and the earlier mark', () => {
  const owner = (status, seat) => entry('s:room:m1', 2, { kind: 'owner' }, { kind: 'text', text: '看一下' },
    { deliveries: [{ target: { seat }, runId: null, status }] });
  const packet = (...entries) => ({ projectId: 'p', terminalId: 't', entries });
  const done = minute => dispatch('run-f', 'frontend', 'done', 1, { endedAt: at(minute) });
  const panes = live.mergePacket(new Map(), packet(owner('delivered', 'frontend'), done(3), handback('run-f', 'frontend', 5)));
  const key = live.paneKey('p', 't'), read = packet({ ...owner('queued', 'backend'), earlier: true }, done(4), handback('run-f', 'frontend', 4));
  const merged = live.mergePacket(panes, read, new Set(panes.get(key).keys())).get(key);
  const [run] = live.liveItems(merged.values()).filter(item => item.kind === 'run');
  assert.deepEqual([run.dispatch.endedAt, run.handback.at, merged.get('m1').earlier], [at(4), at(5), true]);
  assert.deepEqual(merged.get('m1').deliveries.map(({ target, status }) => `${target.seat} ${status}`).sort(),
    ['backend queued', 'frontend delivered'], 'the read’s receipts join the pushed message’s');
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

// The owner decided the roles' talk among themselves is private: it goes to the member windows of its two runs, and the room says only the words that
// call the owner, since those ask the owner to answer.
test('the roles’ talk is no item of the room: only its words calling the owner are said, as the role’s own message', () => {
  const owner = entry('s:room:m1', 5, { kind: 'owner' }, { kind: 'text', text: '@前端 按钮用什么颜色？' }, { targets: [{ seat: 'frontend' }] });
  const reply = entry('s:room:reply:r1', 6, fe, { kind: 'text', text: '用主色。' }, { replyTo: { entryId: 's:room:m1', excerpt: '@前端 按钮用什么颜色？' } });
  const calling = { ...entry('s:room:talk:a4', 9, fe, { kind: 'role-talk', askId: 'a4', from: fe, to: be, question: '@主人 用哪个库？', answer: '先等主人。\n\n@主人 我也想知道。',
    answeredAt: at(11) }), mentionsOwner: true };
  const marked = { ...talk('a5', fe, be, 12, '好'), mentionsOwner: true };
  const items = live.liveItems([talk('a1', fe, be, 1, '叫 room.send'), talk('a2', fe, be, 2), talk('a3', be, fe, 3), owner, reply,
    entry('tools', 7, fe, { kind: 'tool-group', entries: [{ kind: 'command', label: 'Bash', status: 'done', detail: '', output: 'x' }] }),
    entry('lead-words', 8, leadSpeaker, { kind: 'text', text: 'the lead’s own words are its conversation’s' }), calling, marked]);
  assert.deepEqual(kinds(items), [['say', 's:room:m1'], ['say', 's:room:reply:r1'], ['say', 's:room:talk:a4:question'], ['say', 's:room:talk:a4:answer']],
    'no talk line, no count and no state: only the question and the answer that call the owner, each by itself');
  assert.deepEqual(items[1].replyTo, { entryId: 's:room:m1', excerpt: '@前端 按钮用什么颜色？', at: at(5) });
  const [asked, answered] = items.slice(2);
  assert.deepEqual([asked.speaker, asked.text, asked.at, asked.mentionsOwner], [fe, '@主人 用哪个库？', at(9), true], 'the asker says it, at its time');
  assert.deepEqual([answered.speaker, answered.text, answered.at], [be, '先等主人。\n\n@主人 我也想知道。', at(11)], 'the answerer says it, at the answer’s time');
  const card = html(React.createElement(view.RoomLiveItem, { item: asked, projectId: 'p', terminalId: 't', onError() {} }));
  const replyCard = html(React.createElement(view.RoomLiveItem, { item: answered, projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(card, /reading-step-label">前端</, 'an ordinary message under the role’s name');
  assert.match(replyCard, /reading-step-label">后端</, 'the answer renders as an ordinary message under the answerer’s name');
  assert.doesNotMatch(card, /room-talk|aria-expanded|问 后端/, 'nothing of the old talk line');
  assert.doesNotMatch(replyCard, /room-talk|aria-expanded|问 后端|答 /, 'nothing of the old talk line on the answer');
  assert.ok(!readCss('src/features/room/room-live.css').blocks.some(block => block.selectors.some(name => name.includes('room-talk'))), 'no rule is left for it');
  assert.deepEqual(Object.keys(view).sort(), ['RoomLiveItem', 'RoomLiveSource', 'useRoomInserts'], 'no TalkEntry export remains');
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

// A group chat: the lead @-mentions the role with the task, the role at work is one line under its own name and model, and a run that ended is the
// role's own message, whose name is a button.
const steps = markup => [...markup.matchAll(/reading-step-label[^"]*"(?: title="[^"]*")?>([^<]*)<\/(?:b|button)>(?:<span class="reading-step-model"[^>]*>([^<]*)<\/span>)?/g)]
  .map(match => [match[1], match[2] ?? null]);
const drawRun = item => html(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));

test('a dispatch is no second "@后端 任务" bubble from 总指挥: only 后端’s line at work reads "正在处理 任务" with its clock, and no state button', () => {
  const sent = role('backend', 'run-b', 'gemini', 'gemini-4-neon');
  const [item] = live.liveItems([dispatch('run-b', 'backend', 'running', 1, { speaker: sent })]);
  assert.equal(item.speaker, sent, 'the role sent speaks from the first second');
  const card = drawRun(item);
  assert.deepEqual(steps(card).map(([who]) => who), ['后端'], 'the lead’s own words say it sent the role; the room draws no message in its name');
  assert.match(steps(card)[0][1], /gemini-4-neon|Gemini 4 Neon/i, 'the role’s own verified model');
  assert.doesNotMatch(card, /room-order|reading-room-mark|总指挥/, 'no synthetic "@后端 任务" bubble');
  const [order, answer] = card.split('reading-step-label">后端');
  assert.doesNotMatch(order, /reading-step-label/, 'nothing is said before the role’s own line');
  const line = ['<button type="button" class="room-run-line" title="查看进度"><i class="room-run-dot is-running" aria-hidden="true"></i>',
    '<span class="room-run-what"><span class="room-run-state">正在处理</span> backend 的任务</span><time class="room-run-clock">9:00</time></button>'].join('');
  assert.ok(answer.includes(line), 'one borderless line: the dot, what it is doing and its clock');
  assert.doesNotMatch(card, /room-dispatch|room-tag|可写|只读|收到，开始处理/, 'no bordered state button, no tag');
  assert.match(card, /reading-step is-agent is-gemini is-running/, 'the running node is the role’s');
  const two = drawRun(live.liveItems([dispatch('run-b1', 'backend', 'running', 1, { speaker: sent }), dispatch('run-b2', 'backend', 'running', 2, { speaker: sent })])[0]);
  assert.match(two, /另有 1 个进行中/);
});

test('a run stopped midway is one note of the change of task, never the role’s empty report, drawn the same live and reopened, with 查看 for the run', () => {
  const sent = role('frontend', 'run-f'), task = { speaker: sent, title: '原生对话界面' }, endedAt = at(1) + 44000;
  const stop = (minute, patch = {}) => entry('s:room:stop:run-f', minute, sent, { kind: 'run-stop', runId: 'run-f', seat: 'frontend', title: '原生对话界面',
    startedAt: at(1), endedAt, changedFiles: 0, ...patch });
  const stopped = dispatch('run-f', 'frontend', 'stopped', 1, { ...task, endedAt });
  // Live: the packets come one by one, the dispatch updated in place; reopened: main's stored records of the segment, at once.
  let panes = new Map();
  for (const record of [dispatch('run-f', 'frontend', 'running', 1, task), stopped, stop(2)]) panes = live.mergePacket(panes, { projectId: 'p', terminalId: 't', entries: [record] });
  const [item] = live.liveItems(panes.get(live.paneKey('p', 't')).values());
  const note = drawRun(item);
  assert.equal(drawRun(live.liveItems([stopped, stop(2)])[0]), note, 'reopened, the conversation draws the same note');
  assert.match(note, /<p class="reading-status reading-routing-notice room-stop" role="note">前端的任务「原生对话界面」中途停止 · 已用时 0:44 <button type="button" class="room-wake-open">查看<\/button><\/p>/);
  assert.doesNotMatch(note, /文件改动|room-checks|room-handback|room-who|reading-step-label/, 'no counts of a report and no message in the role’s name');
  assert.equal(item.current, false, 'a stopped run is not in progress');
  // A record from before main told a stop from a report kept an empty handback: the run is the same note, with the files it left.
  const legacy = entry('s:room:handback:run-f', 2, sent, { kind: 'handback', runId: 'run-f', summary: '', changedFiles: 2, checks: { passed: 0, failed: 0 }, needsDecision: 0 });
  assert.match(drawRun(live.liveItems([stopped, legacy])[0]),
    /room-stop" role="note">前端的任务「原生对话界面」中途停止 · 已用时 0:44 · 改动了 2 个文件，仍留在工作区 <button type="button" class="room-wake-open">查看<\/button><\/p>/);
  // Who stopped it and the task after it are said only when main proved them.
  const proved = drawRun(live.liveItems([stopped, stop(2, { by: 'lead', changedFiles: 1, next: { runId: 'run-g', title: '成员窗口私聊' } })])[0]);
  assert.match(proved, /前端的任务「原生对话界面」被总指挥中途停止 · 已用时 0:44 · 改动了 1 个文件，仍留在工作区 · 改为：成员窗口私聊 <button type="button" class="room-wake-open">查看<\/button><\/p>/);
  // A run the owner started has no dispatch line: its stop alone is the note.
  assert.match(drawRun(live.liveItems([stop(2)])[0]), /前端的任务「原生对话界面」中途停止 · 已用时 0:44 <button type="button" class="room-wake-open">查看<\/button><\/p>/);
});

test('the role’s line, question and own message stay under its name; a run that ended with nothing handed back says how it ended and how long it took', () => {
  const sent = role('backend', 'run-b');
  const waiting = drawRun(live.liveItems([dispatch('run-b', 'backend', 'waiting', 1, { speaker: sent }), question('run-b', 'backend', 3)])[0]);
  assert.match(waiting.split('reading-step-label">后端')[1], /room-run-dot is-waiting.*等你确认<\/span> backend 的任务<\/span><\/button>.*用哪种颜色？.*去确认/s,
    'waiting: the line says so with no clock, the question under it');
  assert.doesNotMatch(waiting, /room-run-clock|收到，开始处理。/);
  const back = drawRun(live.liveItems([dispatch('run-b', 'backend', 'done', 1, { speaker: sent, endedAt: at(4) }), handback('run-b', 'backend', 4)])[0]);
  assert.deepEqual(steps(back), [['后端', 'GPT-6.2-Sol']], 'the role’s message keeps its name and model in its head');
  assert.match(back, new RegExp('<div class="reading-step-head"><button type="button" class="reading-step-label room-who" title="查看过程 · 用时 3:00 · 3 个文件改动">后端</button>'
    + `<span class="reading-step-model"[^>]*>[^<]*</span><time [^>]*>22:04</time></div>`),
  'its head is the lead’s: its name (a button, how long it took and the files it changed on hover), its model and its time');
  assert.match(back.split('room-who')[1],
    /class="room-report-body"><div class="room-report-lead">.*已完成按钮。.*<\/div>/s, 'the opening first, under the head');
  assert.match(back, /<div class="room-report-lead">.*?<\/div><\/div><div class="reading-proof"><div class="reading-facts"><button type="button" class="soft-tag is-done"[^>]*>5 项检查通过<svg data-icon="CaretDown"><\/svg><\/button><button type="button" class="soft-tag is-failed"[^>]*>1 项检查没通过/,
    'its checks are the lead’s tags, in its words, right under the opening');
  assert.doesNotMatch(back, /room-run-line|room-dispatch|已交回|可写/, 'a run that ended is no line and no state button');
  for (const [state, said] of [['failed', '执行失败。'], ['done', '已完成。']]) {
    const ended = drawRun(live.liveItems([dispatch('run-b', 'backend', state, 1, { speaker: sent, endedAt: at(2) })])[0]);
    assert.match(ended.split('room-who')[1], new RegExp(`<p class="room-run-said">${said}</p><p class="room-handback-facts"><span>用时 1:00</span></p>`), state);
    assert.equal(/reading-step is-agent is-codex is-failed/.test(ended), state === 'failed', `${state}: only a failed run marks its node`);
  }
  const old = drawRun(live.liveItems([dispatch('run-b', 'backend', 'running')])[0]);
  assert.deepEqual(steps(old), [['后端', null]], 'an older record without the role is named by its seat, with no model');
  assert.match(old, /data-icon="Robot"/);
});

// The owner's choice (layout B, then only the conclusion and its data): a report shows its opening, then the rest of its words whole, nothing folded.
test('a role’s question speaks as the role, plainly and with a way to answer; a handback shows its opening with no counts and the rest of its words unfolded', () => {
  const items = live.liveItems([dispatch('run-f', 'frontend', 'waiting'), question('run-f', 'frontend', 3)]);
  const asked = html(React.createElement(view.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(asked, /data-agent-brand="openai"|agent-brand/);
  assert.match(asked, /reading-step-label">前端</);
  assert.match(asked, /用哪种颜色？/);
  assert.match(asked, /<button type="button" class="button small">去确认<\/button>/);
  assert.doesNotMatch(asked, /role="dialog"|role="alertdialog"/, 'no popup');
  const lead = live.liveItems([dispatch('run-f', 'frontend', 'waiting'), question('run-f', 'frontend', 3, 'lead')]);
  assert.match(html(React.createElement(view.RoomLiveItem, { item: lead[0], projectId: 'p', terminalId: 't', onError() {} })), /等总指挥回答/);
  const long = ['按钮做完了。', '', ...Array.from({ length: 8 }, (_, index) => `- 第 ${index + 1} 条`)].join('\n');
  const back = live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, long)]);
  const card = html(React.createElement(view.RoomLiveItem, { item: back[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(card, /<div class="room-report-lead">.*按钮做完了。.*<\/div><div class="room-report-points">/, 'the opening, then the rest');
  assert.match(card, /<div class="reading-step is-agent is-codex is-latest is-report">/, 'a report’s step');
  assert.match(card, /room-who" title="查看过程 · 3 个文件改动"/, 'the files changed are on the name’s hover');
  assert.doesNotMatch(card, /room-report-meta/, 'and nowhere in the head');
  const css = readCss('src/features/room/room-report.css');
  assert.ok(!css.blocks.some(block => block.selectors.some(name => /room-checks|room-report-panel|room-report-check/.test(name))), 'no rule is left for counts or folds');
  assertRule(css, '.room-report-lead', { 'font-size': 'calc(var(--fs-verdict) * var(--reading-text, 1))', 'font-weight': 'var(--fw-strong)' });
  assert.equal(css.rule('.reading-step.is-report > .reading-step-body'), undefined, 'no box: the head and the words keep the lead’s own edges');
  assertRule(css, '.room-report', { padding: '0 16px 0 var(--turn-pad)' }, 'the padding of the lead’s reply');
  assert.match(card, /<div class="reading-turn"><div class="room-report">/, 'on the lead’s content edge');
  const who = readCss('src/features/room/room-live.css');
  assert.equal(who.rule('.room-who')['text-decoration'], undefined, 'the name reads as the lead’s');
  assertRule(who, '.room-who:is(:hover, :focus-visible)', { 'text-decoration': 'underline dotted currentColor' }, 'and tells it is a button once pointed at or focused');
  assert.match(card, /<div class="room-report-lead"><div class="md">【@总指挥】按钮做完了。<\/div><\/div>/, 'the opening sentence leads');
  assert.ok(card.includes(`<div class="room-report-points"><div class="md">${long.slice(long.indexOf('- '))}</div></div>`), 'the rest is one text, every point whole');
  assert.doesNotMatch(card, /详细说明|room-report-panel|aria-expanded|hidden=""/, 'nothing is folded');
  assert.doesNotMatch(card, /打开分屏/, 'no split to open');
  assert.equal((card.match(/<button /g) ?? []).length, 3, 'the role’s name and its two tags, which open the member window, are the only buttons');
});

test('a report draws none of 完成状态, 改动摘要 or 详细说明: the checks, findings and unchecked items beside its words are left off the card', () => {
  const back = handback('run-f', 'frontend', 6, '按钮做完了。样式也对齐了。还补了一条测试。');
  Object.assign(back.blocks[0], { findings: ['按钮改成 `<button>`', '颜色用主题变量'], unverified: ['没有在 macOS 上看'],
    ran: [{ command: 'npm test', status: 'pass', note: '12/12' }, { command: 'npx tsc', status: 'fail' }] });
  const card = drawRun(live.liveItems([dispatch('run-f', 'frontend', 'done'), back])[0]);
  assert.match(card, /<div class="room-report-lead"><div class="md">【@总指挥】按钮做完了。<\/div><\/div>/,
    'the opening is the first sentence alone');
  assert.ok(card.includes('<div class="room-report-points"><div class="md">样式也对齐了。还补了一条测试。</div></div>'),
    'the rest of the first paragraph is shown under it');
  assert.doesNotMatch(card, /完成状态|改动摘要|详细说明|没有验证/, 'no folded part is named');
  assert.doesNotMatch(card, /npm test|npx tsc|12\/12|主题变量|macOS|room-report-panel|room-report-check/, 'and none of their contents is drawn');
});

test('the decision a report leaves stands apart under its opening, with main’s question words when main recorded them, else its count', () => {
  const decided = handback('run-f', 'frontend', 6, ['按钮做完了。', '', '- 第一条'].join('\n'));
  decided.blocks[0].needsDecision = 2;
  const asked = { ...question('run-f', 'frontend', 6, 'lead'), blocks: [{ kind: 'role-question', runId: 'run-f', text: '报错提示放哪里？', awaiting: 'lead' }] };
  const draw = entries => drawRun(live.liveItems([dispatch('run-f', 'frontend', 'done'), ...entries])[0]);
  const card = draw([decided, asked]);
  assert.match(card, new RegExp('<div class="room-report-lead">.*</div><div class="room-report-decide reading-status is-waiting" role="note"><span class="room-report-decide-head">'
    + '<span class="room-report-decide-label">待总指挥决定</span><span class="room-report-decide-more">另有 1 件</span></span>'
    + '<div class="room-report-decide-text"><div class="md">报错提示放哪里？</div></div></div><div class="room-report-points">', 's'),
  'between the opening and the rest of the words; the count of the others holds with the label, never alone on a line');
  assert.doesNotMatch(card, /room-question-body|等总指挥回答/, 'said in the report, not as a second question');
  const bare = draw([decided]);
  assert.match(bare,
    /<div class="room-report-decide reading-status is-waiting" role="note"><span class="room-report-decide-head"><span class="room-report-decide-label">2 件事待总指挥决定<\/span><\/span><\/div>/,
    'without the words, the count');
  const earlier = { ...asked, id: 's:room:question:run-f:early', at: at(3) };
  assert.doesNotMatch(draw([decided, earlier]), /报错提示放哪里/, 'a question asked while it worked is not taken for the decision');
  const css = readCss('src/features/room/room-report.css');
  assert.deepEqual(css.declarations.filter(({ selector, property }) => selector.includes('decide') && /^(?:background|border|box-shadow|color$)/.test(property)).map(({ selector, property, value }) => [selector, property, value]),
    [['.room-report-decide-label', 'color', 'var(--text-2)']], 'no box: the look of the lead’s 需要你决定 line, its label in a text button’s ink');
  assertRule(css, '.room-report-decide-head', { flex: 'none' });
});

test('a handback and a question are laid out as Markdown, never as one plain paragraph; a report is its own words piece by piece, a short one whole', () => {
  const summary = ['## 前端改动摘要', '- 改了 `<section>`', '- 第二条', '- 第三条'].join('\n'), ask = ['## 选哪种？', '- `<section>`'].join('\n');
  const md = text => `<div class="md">${text.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>`;
  const draw = item => html(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));
  const back = draw(live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, summary)])[0]);
  assert.ok(back.includes('<div data-reading-entry="run:run-f:handback" class="room-report-body">'
    + `<div class="room-report-lead">${md(`${toLead}## 前端改动摘要`)}</div><div class="reading-proof">`), 'the opening goes to Markdown as written');
  assert.ok(back.includes(`<div class="room-report-points">${md('- 改了 `<section>`\n- 第二条\n- 第三条')}</div></div></div>`), 'and so does the rest, unfolded');
  assert.doesNotMatch(back, /<p[^>]*>## 前端改动摘要/, 'no raw heading in a paragraph');
  const short = draw(live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, '**已完成**')])[0]);
  assert.ok(short.includes(`<div class="room-report-lead">${md(`${toLead}**已完成**`)}</div>`), 'a short summary is its opening alone');
  assert.doesNotMatch(short, /room-report-points/, 'and nothing under it');
  const asked = { ...question('run-f', 'frontend', 3), blocks: [{ kind: 'role-question', runId: 'run-f', text: ask, awaiting: 'owner' }] };
  const card = draw(live.liveItems([dispatch('run-f', 'frontend', 'waiting'), asked])[0]);
  assert.ok(card.includes(`<div data-reading-entry="run:run-f:question" class="room-question-body">${md(ask)}</div>`), 'the question goes to Markdown');
  assert.doesNotMatch(card, /<p>## 选哪种/, 'no raw question in a paragraph');
  // A report's list has the dots, the numbers and the indent of the lead's: no rule of its own touches them.
  const css = readCss('src/features/room/room-report.css');
  assert.deepEqual(css.declarations.filter(({ selector, property }) => /\b(?:ul|ol|li)\b/.test(selector) && property !== 'max-width' && property !== 'box-sizing'), []);
  assert.ok(css.blocks.every(block => block.selectors.every(name => /^(?::is\()?\.room-report/.test(name))),
    'every rule is scoped to the report');
});

test('a handback opens with the lead’s @ mark by the team’s name, never twice when its words already open with it', () => {
  const draw = (summary, seats = team) => {
    const saved = team; team = seats;
    try { return html(React.createElement(view.RoomLiveItem, { item: live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, summary)])[0],
      projectId: 'p', terminalId: 't', onError() {} })); } finally { team = saved; }
  };
  const marks = card => (card.match(/@ ?总指挥|@Orchestrator|@指挥官/g) ?? []).length;
  const opening = to => `<div class="room-report-lead"><div class="md">【@${to}】按钮已完成。</div>`, words = opening('总指挥');
  const plain = draw('按钮已完成。');
  assert.ok(plain.includes(words), 'the mark opens the first sentence');
  assert.equal(marks(plain), 1);
  for (const own of ['@总指挥 按钮已完成。', '  @总指挥：按钮已完成。', '@Orchestrator, 按钮已完成。', '@ 总指挥按钮已完成。', '**@总指挥**：按钮已完成。']) {
    const card = draw(own);
    assert.equal(marks(card), 1, `${own}: one mark`);
    assert.ok(card.includes(words), `${own}: its own mark is taken off the words`);
  }
  assert.ok(draw('@总指挥们 按钮已完成。').includes('<div class="md">【@总指挥】@总指挥们 按钮已完成。</div>'), 'another word that only begins the same stays');
  const renamed = { ...team, names: new Map([...team.names, ['lead', { name: '指挥官', custom: true }]]) };
  const custom = draw('@指挥官 按钮已完成。', renamed);
  assert.ok(custom.includes(opening('指挥官')), 'a renamed lead is marked by its name, once');
  assert.equal(marks(custom), 1);
  // Without an opening the mark goes with the first piece; above a decision, or with no words at all, it has a line of its own.
  const long = `${'很'.repeat(60)}。`, alone = '<p class="room-report-to"><span class="reading-room-to"><span class="reading-room-mark">@总指挥</span></span></p>';
  const report = (summary, needsDecision) => { const back = handback('run-f', 'frontend', 6, summary); back.blocks[0].needsDecision = needsDecision;
    return drawRun(live.liveItems([dispatch('run-f', 'frontend', 'done'), back])[0]); };
  assert.ok(report(long, 0).includes(`<div class="room-report-points"><div class="md">${toLead}${long}</div></div><div class="reading-proof">`));
  assert.ok(report(long, 1).includes(`${alone}<div class="room-report-decide `) && !report(long, 1).includes(toLead));
  assert.ok(report('', 1).includes(`<div class="room-report">${alone}<div class="room-report-decide `));
  assert.ok(report('@总指挥', 0).includes(`<div class="room-report">${alone}<div class="reading-proof">`), 'words that are only the mark');
  assert.ok(report('好了。\n\n@ 后端 请看，@测试 等着。', 0).includes('<div class="md">@后端 请看，@测试 等着。</div>'), 'the team’s names are read as in the lead’s reply');
});

// The words of a handback that calls the owner are several blocks (Markdown sets the @主人 paragraph apart); laid out side by side in the mark's row
// they shared its width, and the bullet list above the @主人 paragraph was squeezed to a column a few characters wide.
test('a handback that calls the owner stacks its pieces in one column at full width, the @主人 piece among them', () => {
  // The reading view's own Markdown, which sets the @主人 paragraph apart; only its parser and sanitizer are stood in by the source text.
  const { './Markdown': _stand, ...others } = stands;
  const saved = { window: globalThis.window, create: document.createElement };
  globalThis.window = { agentrix: {} };
  document.createElement = () => ({ innerHTML: '', querySelectorAll: () => [] });
  let card;
  try {
    const real = rendererLoader({ ...others, './useLongMarkdown': { QUICK: 1e6, useLongMarkdown: () => undefined }, './markdown-escape': { readingMarked: { parse: text => text } },
      dompurify: { __esModule: true, default: () => ({ sanitize: text => text, isSupported: true }) } }, relative)('src/features/room/RoomLive.tsx');
    const summary = ['- 修好了历史消息里汇报正文的宽度', '- 新增一条测试', '- 第三条', '- 第四条', '- 第五条', '', '@主人 要不要放进下一个测试版？', '', '其余都已检查。'].join('\n');
    const back = { ...handback('run-f', 'frontend', 6, summary), mentionsOwner: true };
    card = html(React.createElement(real.RoomLiveItem, { item: live.liveItems([dispatch('run-f', 'frontend', 'done'), back])[0], projectId: 'p', terminalId: 't', onError() {} }));
  } finally {
    if (saved.window === undefined) delete globalThis.window; else globalThis.window = saved.window;
    document.createElement = saved.create;
  }
  const after = mark => card.slice(card.indexOf(mark) + mark.length);
  const column = after('<div class="room-report-points">');
  assert.deepEqual(topElements(column), ['<div class="reading-owner-parts">'], 'the words are one box, the @主人 paragraph in it, and nothing shares its rows');
  assert.ok(column.includes('reading-owner-ask'), 'the @主人 paragraph is set apart and shown');
  assert.doesNotMatch(card, /room-report-panel|room-report-asks|详细说明/, 'nothing is folded');
});

// The opening tags of the elements at the top of a piece of markup, in order, until the closing tag of the element it began inside.
function topElements(markup) {
  const found = [], tag = /<(\/?)(\w+)[^>]*?(\/?)>/g;
  for (let depth = 0, match; depth >= 0 && (match = tag.exec(markup));) {
    if (!match[1] && depth === 0) found.push(match[0]);
    if (!match[3] && !['br', 'img', 'hr', 'input'].includes(match[2])) depth += match[1] ? -1 : 1;
  }
  return found;
}

// The blank the owner saw above a handback's facts: Markdown handed the row beside the lead's mark the @主人 paragraph and the words around it as
// siblings, the row made them columns, the paragraph's one-line width took the row and the words around it were laid out zero wide, a tall column
// each character on its own line, clipped to nothing by their paint containment. Markdown keeps its parts in one box, whatever its parent lays out.
test('Markdown that sets the @主人 paragraph apart gives its parent one box, so no row spreads its words into columns', () => {
  const { './Markdown': _stand, ...others } = stands;
  const saved = { window: globalThis.window, create: document.createElement };
  globalThis.window = { agentrix: {} };
  document.createElement = () => ({ innerHTML: '', querySelectorAll: () => [] });
  const summary = ['- 修好了上翻时的空白', '- 新增一条测试', '', '@主人 三件事要你定：发不发测试版、要不要改名、何时合并？', '', '其余都已检查。'].join('\n');
  let words, card;
  try {
    const real = rendererLoader({ ...others, './useLongMarkdown': { QUICK: 1e6, useLongMarkdown: () => undefined }, './markdown-escape': { readingMarked: { parse: text => text } },
      dompurify: { __esModule: true, default: () => ({ sanitize: text => text, isSupported: true }) } }, relative);
    words = html(React.createElement(real('src/features/reading/Markdown.tsx').Markdown, { text: summary, ownerAsk: true }));
    const back = { ...handback('run-f', 'frontend', 6, summary), mentionsOwner: true };
    card = html(React.createElement(real('src/features/room/RoomLive.tsx').RoomLiveItem, { item: live.liveItems([dispatch('run-f', 'frontend', 'done'), back])[0],
      projectId: 'p', terminalId: 't', onError() {} }));
  } finally {
    if (saved.window === undefined) delete globalThis.window; else globalThis.window = saved.window;
    document.createElement = saved.create;
  }
  assert.deepEqual(topElements(words), ['<div class="reading-owner-parts">'], 'the words, the @主人 paragraph and the words after it are one box');
  // Each part is laid out as Markdown, or shown plain until it is: words either way.
  assert.deepEqual(topElements(words.slice('<div class="reading-owner-parts">'.length)).map(open => open.match(/class="([^"]+)"/)[1] === 'reading-owner-ask' ? 'ask' : 'words'),
    ['words', 'ask', 'words'], 'stacked in order');
  for (const said of ['修好了上翻时的空白', '三件事要你定', '其余都已检查。']) assert.ok(words.includes(said), `${said} is drawn`);
  const box = card.slice(card.indexOf('<div class="room-report-points">') + '<div class="room-report-points">'.length);
  assert.deepEqual(topElements(box), ['<div class="reading-owner-parts">'], 'the report holds the one box');
  assertRule(readCss('src/features/reading/owner-ask.css'), '.reading-owner-parts', { 'min-width': '0' });
});

// The roles' talk is private: a run's member window draws what that run asked and was asked, the asker's and the answerer's windows alike.
test('a run’s talk is its member window’s: each question and answer one message to the other side, in time order, two roles of one seat apart', () => {
  const be2 = role('backend', 'run-b2');
  const answered = { ...talk('a1', fe, be, 1, '叫 room.send'), mentionsOwner: true };
  answered.blocks = [{ ...answered.blocks[0], question: '@主人 接口叫什么？', answeredAt: at(4) }];
  const entries = [answered, talk('a2', fe, be2, 2), talk('a3', be2, fe, 3, '好')];
  const said = runId => live.runTalk(entries, runId).map(message => [message.key, message.speaker.runId, message.to.runId, message.at]);
  assert.deepEqual(said('run-f'), [['a1:question', 'run-f', 'run-b', at(1)], ['a2:question', 'run-f', 'run-b2', at(2)], ['a3:question', 'run-b2', 'run-f', at(3)],
    ['a3:answer', 'run-f', 'run-b2', at(3)], ['a1:answer', 'run-b', 'run-f', at(4)]], 'the asker’s window: its questions and the answers to it, by time');
  assert.deepEqual(said('run-b'), [['a1:question', 'run-f', 'run-b', at(1)], ['a1:answer', 'run-b', 'run-f', at(4)]], 'the answerer’s window holds the same pair');
  assert.deepEqual(said('run-b2').map(([key]) => key), ['a2:question', 'a3:question', 'a3:answer'], 'the other 后端 has its own talk, never the first’s');
  assert.deepEqual(said('run-x'), []);
  const [question, answer] = live.runTalk(entries, 'run-b');
  assert.deepEqual([question.text, question.mentionsOwner, answer.text, answer.mentionsOwner], ['@主人 接口叫什么？', true, '叫 room.send', false],
    'only words that call the owner are marked so');
});

const drawTalk = message => html(React.createElement(load('src/features/room/RoomTalk.tsx').RoomTalkMessage, { message, projectId: 'p' }));
const atMark = name => `【@${name}】`;

// Three 后端 at once: a message names each side by its task, so the owner reads which role said it to which; one role of a seat keeps the seat's name.
test('a talk message reads as a chat message: the speaker’s name, its words opening with @对方 as a message’s @ is marked, each side by its task when its seat has several at work', () => {
  const be2 = role('backend', 'run-b2'), be3 = role('backend', 'run-b3');
  const titled = (runId, seat, title, minute = 0) => dispatch(runId, seat, 'running', minute, { title });
  const runs = [titled('run-f', 'frontend', '原生对话界面：断线提示'), titled('run-b', 'backend', '原生会话路由：接回原对话'),
    titled('run-b2', 'backend', 'agy 原生模块'), titled('run-b3', 'backend', '合作效率与质量统计')];
  const [question, answer] = live.runTalk([...runs, talk('a1', fe, be, 1, '叫 room.send')], 'run-b');
  const asked = drawTalk(question);
  assert.match(asked, /<b>前端<\/b><time/, 'the speaker alone in its seat is named by the seat');
  assert.ok(asked.includes(`<div class="room-talk-message-body"><div class="md">${atMark('后端（原生会话路由）')}接口叫什么？</div></div>`),
    'the words open with @ the other side, by its task, and go to Markdown');
  const said = drawTalk(answer);
  assert.match(said, /<b title="后端（原生会话路由：接回原对话）">后端（原生会话路由）<\/b>/, 'the answerer by its task, the full title its tooltip');
  assert.ok(said.includes(`<div class="md">${atMark('前端')}叫 room.send</div>`));
  assert.ok(drawTalk({ ...answer, text: '@前端 叫 room.send' }).includes(`<div class="md">${atMark('前端')}叫`), 'a name the words open with already is said once');
  assert.doesNotMatch(said, /room-talk-head|aria-expanded|<b>[问答]<\/b>/, 'no fold, no 问/答 label');
  const among = drawTalk(live.runTalk([...runs, talk('a2', be2, be3, 2)], 'run-b3')[0]);
  assert.match(among, /<b title="后端（agy 原生模块）">后端（agy 原生模块）<\/b>/);
  assert.ok(among.includes(atMark('后端（合作效率与质量统计）')), 'two roles of one seat, each by its task');
  const lone = live.runTalk([titled('run-f', 'frontend', '界面'), titled('run-b', 'backend', '路由'), talk('a1', fe, be, 1)], 'run-f')[0];
  assert.deepEqual([lone.speakerTask, lone.toTask], [null, null], 'one role per seat: the seat’s name alone');
  assert.doesNotMatch(drawTalk(lone), /title=/);
  const unknown = live.runTalk([titled('run-b2', 'backend', '统计'), talk('a3', fe, be, 1)], 'run-b')[0];
  assert.equal(unknown.toTask, null, 'a run the room holds no dispatch for is not guessed');
  const ended = live.runTalk([titled('run-b', 'backend', '路由'), dispatch('run-b2', 'backend', 'done', 0, { endedAt: at(0) }), talk('a1', fe, be, 1)], 'run-f')[0];
  assert.equal(ended.toTask, null, 'a run of the seat that ended before the talk does not count');
  const css = readCss('src/features/room/room-talk.css');
  assert.equal(css.rule('.room-talk-message-body').display, undefined, 'the mark and the words are one text');
});

test('a picture a report names shows as a small thumbnail under its words and a page as one line of its short name; a report that names none has no cards', () => {
  const picture = 'D:/codex-home/generated_images/session-1/exec-1.png', page = 'D:/work/.agentrix/acceptance/report.html';
  const summary = ['## 信息架构与布局', '', `- [打开设计图（1536 × 1024 PNG）](<${picture}>)`, `- 报告页 ${page}`, '- 第三条', '- 第四条'].join('\n');
  const draw = item => html(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));
  const back = draw(live.liveItems([dispatch('run-d', 'designer', 'done'), handback('run-d', 'designer', 6, summary)])[0]);
  const [above, after] = back.split('<div class="file-cards is-compact">');
  assert.ok(after, 'the report carries its files, compact');
  assert.match(above, /<div data-reading-entry="run:run-d:handback" class="room-report-body">/, 'the words above the files');
  assert.match(after, new RegExp(`<div class="file-card is-image is-thumb"><button type="button" class="file-card-view" data-reading-path="${picture}"[^>]*aria-label="打开 exec-1.png"`),
    'the picture is a thumbnail button that opens it larger, asked of main by the path the role named');
  assert.match(after, new RegExp(`<div class="file-card is-html is-link"><button type="button" class="file-card-name" data-reading-path="${page}"[^>]*>.*report\\.html</button>`),
    'the page is one line of its short name');
  assert.doesNotMatch(after, /file-card-doc|<video/, 'no large preview in a report');
  assertRule(readCss('src/features/reading/file-cards.css'), '.file-cards.is-compact .file-card.is-thumb', { width: '96px' });
  const plain = draw(live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, '已完成按钮。')])[0]);
  assert.doesNotMatch(plain, /file-cards/);
  const closed = draw(live.liveItems([dispatch('run-d', 'designer', 'done'),
    handback('run-d', 'designer', 6, `设计好了。\n\n【交付】\n问题：没有图\n原因：没画\n结果：见 ${page}`)])[0]);
  assert.match(closed, /<div class="md">【@总指挥】设计好了。<\/div>/);
  assert.doesNotMatch(closed, /【交付】|没有图/, 'a complete closing 【交付】 block is not drawn');
  assert.ok(closed.includes(`data-reading-path="${page}"`), 'and the page only it names still has its card');
});

test('an owner-reply quotes the owner above its words', () => {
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
  const items = live.liveItems(live.asHeld([dispatch('run-b', 'backend', 'running'), owner, pictures])), say = items.filter(item => item.kind === 'say');
  assert.deepEqual(say.map(item => [item.key, item.to, item.imagesOmitted]), [['s:room:m1', ['frontend', 'backend', null], true], ['s:room:m2', ['backend'], true]],
    'a run is named by its seat; pictures alone still say something');
  const bubble = html(React.createElement(view.RoomLiveItem, { item: say[0], projectId: 'p', terminalId: 't', onError() {} }));
  const marks = names => names.map(name => `<span class="reading-room-mark">@${name}</span>`).join(' ');
  assert.match(bubble, new RegExp(`reading-user-quote.*上一句.*<p class="is-folded"><span class="reading-room-to">${marks(['前端', '后端', '角色'])}</span> 按钮用什么颜色？</p>`, 's'),
    'the quote above, then "@前端 @后端 @角色" before the words in one paragraph');
  assert.match(bubble, /图片已省略，文字仍然保留。/);
  const keys = sent => live.withoutSent(items, sent).map(item => item.key);
  assert.deepEqual(keys([{ messageId: 'm1' }]).filter(key => key.startsWith('s:room:m')), ['s:room:m2'], 'main’s record id is the message’s');
  assert.equal(keys([]).length, items.length);
  const reply = entry('s:room:reply:r1', 7, fe, { kind: 'text', text: '按钮用什么颜色？' });
  assert.deepEqual(live.withoutSent(live.liveItems([reply]), [{ messageId: 'reply:r1' }]).map(item => item.key), ['s:room:reply:r1'], 'a role’s words are never the owner’s');
  // The lead got it as well: the lead's conversation draws the one message with every mark, so the room never draws its record a second time.
  const both = { ...entry('s:room:m3', 8, { kind: 'owner' }, { kind: 'text', text: '目前还有遗留问题吗' }, { targets: [{ seat: 'test' }] }), withLead: true };
  assert.deepEqual(live.liveItems([both, owner]).filter(item => item.kind === 'say').map(item => item.key), ['s:room:m1']);
});

test('the owner’s message to roles, drawn from the room’s record once the window that sent it is gone, still says each role’s receipt', () => {
  const sent = entry('s:room:m4', 5, { kind: 'owner' }, { kind: 'text', text: '看下这张图' }, { targets: [{ seat: 'frontend' }, { runId: 'run-b' }],
    deliveries: [{ target: { seat: 'frontend' }, runId: 'run-f', status: 'resumed' },
      { target: { runId: 'run-b' }, runId: 'run-b', status: 'failed', reason: '远程项目暂不支持从群聊直接发送给角色。' }] });
  sent.blocks.push({ kind: 'images', items: [{ status: 'ready', src: 'data:image/jpeg;base64,AA' }], count: 1 });
  const [say] = live.liveItems(live.asHeld([dispatch('run-b', 'backend', 'running'), sent])).filter(item => item.kind === 'say');
  assert.deepEqual(say.deliveries, [{ seat: 'frontend', runId: 'run-f', status: 'resumed' }, { seat: 'backend', copy: { runId: 'run-b' }, status: 'failed', reason: '远程项目暂不支持从群聊直接发送给角色。' }],
    'a run’s receipt by its seat, main’s reason as main gave it');
  const draw = recorded => html(React.createElement(view.RoomLiveItem, { item: say, projectId: 'p', terminalId: 't', onError() {}, resend: { recorded: new Map(recorded), send() {} } }));
  const bubble = draw([['m5', ['backend']]]);
  assert.match(bubble, /<small role="status">前端 已接着上次的会话<\/small>/);
  assert.match(bubble, /<div class="reading-undelivered" role="alert"><small>后端 未送达：远程项目暂不支持从群聊直接发送给角色。<\/small><button type="button" class="text-button">重新发送<\/button><\/div>/,
    'the owner may send it again to the role it never reached');
  assert.match(draw([['m4', ['backend']]]), /未送达：远程项目暂不支持从群聊直接发送给角色。<\/small><\/div>/, 'a send record of this window stands for that role: its draft is the one way');
  assert.match(bubble, /<img src="data:image\/jpeg;base64,AA"/, 'its picture stays');
  const words = entry('s:room:reply:r2', 6, fe, { kind: 'text', text: '收到' }, { deliveries: sent.deliveries });
  assert.deepEqual(live.liveItems([words])[0].deliveries, [], 'a role’s words carry no receipt');
  const plain = html(React.createElement(view.RoomLiveItem, { item: live.liveItems([entry('s:room:m5', 7, { kind: 'owner' }, { kind: 'text', text: 'hi' },
    { targets: [{ seat: 'frontend' }] })])[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.equal(/role="status"|reading-undelivered/.test(plain), false, 'a record without receipts says none');
});

// A role marked while offline: main keeps the message until it comes online (waiting, with main's reason), the owner may take it back, and the bubble
// this window sent takes main's later receipt; a role called directly that queues behind another role's file changes says behind whom.
test('a message waiting for an offline role says so in the quiet line with 撤回; queued behind a role names it; the bubble takes main’s later receipt', () => {
  const owner = (id, minute, deliveries) => entry(`s:room:${id}`, minute, { kind: 'owner' }, { kind: 'text', text: '上线后看下' },
    { targets: deliveries.map(delivery => delivery.target), deliveries });
  const waiting = owner('m6', 5, [{ target: { seat: 'frontend' }, runId: null, status: 'waiting', reason: '还没给它配模型。', expiresAt: at(50) }]);
  const queued = owner('m7', 6, [{ target: { seat: 'backend' }, runId: 'run-b', status: 'queued', blockedBy: { seat: 'frontend', name: '前端' }, accessNote: 'scope_required' }]);
  const copy = owner('m8', 7, [{ target: { seat: 'backend' }, runId: 'run-c', status: 'delivered', receiver: '后端 #2' }]);
  assert.deepEqual(live.liveItems([copy])[0].deliveries, [{ seat: 'backend', status: 'delivered', receiver: '后端 #2' }], 'the copy that got it');
  const items = live.liveItems([waiting, queued]);
  assert.deepEqual(items.map(item => item.deliveries), [[{ seat: 'frontend', status: 'waiting', reason: '还没给它配模型。', expiresAt: at(50) }],
    [{ seat: 'backend', status: 'queued', blockedBy: { seat: 'frontend', name: '前端' }, accessNote: 'scope_required' }]], 'main’s fields as main gave them');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: { room: { withdraw: async () => ({ ok: true }) } } } });
  try {
    const card = html(React.createElement(view.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} }));
    assert.match(card, /<small role="status">等前端上线：还没给它配模型。 · 最晚等到 11月30日 22:50<\/small><div class="reading-receipt-actions"><button type="button" class="text-button">撤回<\/button><\/div>/);
    assert.doesNotMatch(card, /reading-undelivered|is-undelivered/, 'waiting is no warning');
  } finally { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; }
  assert.doesNotMatch(html(React.createElement(view.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} })), /撤回/,
    'a main that cannot take it back offers no 撤回');
  assert.match(html(React.createElement(view.RoomLiveItem, { item: items[1], projectId: 'p', terminalId: 't', onError() {} })),
    /<small role="status">排队中：前端正在改文件 · 这次只读：没有给它指定可改的文件范围<\/small>/);
  const started = owner('m6', 9, [{ target: { seat: 'frontend' }, runId: 'run-f', status: 'started' }]);
  const packet = (entries, more) => ({ projectId: 'p', terminalId: 't', entries, ...more });
  assert.deepEqual(live.toldBy('t', live.asHeld([started, queued])), { terminalId: 't', messages: [{ messageId: 'm6', deliveries: started.deliveries },
    { messageId: 'm7', deliveries: queued.deliveries }] }, 'by main’s message id, for the send records and the bubbles');
  const reply = entry('s:room:reply:r3', 7, fe, { kind: 'text', text: '收到' }, { deliveries: started.deliveries });
  assert.equal(live.toldBy('t', [reply]), null, 'a role’s words are no receipt');
  // The room's own copy, drawn when this window holds no bubble, keeps main's last word on each member as a bubble does.
  const late = [[started], [waiting], [queued], [owner('m7', 6, [{ target: { seat: 'test' }, runId: null, status: 'failed' }])]]
    .reduce((panes, entries) => live.mergePacket(panes, packet(entries)), new Map()).get(live.paneKey('p', 't'));
  assert.deepEqual([...late.values()].map(({ deliveries }) => deliveries.map(({ target, status }) => [target.seat, status])),
    [[['frontend', 'started']], [['backend', 'queued'], ['test', 'failed']]]);
});

// A role that woke an idle colleague to ask it: one quiet line of who asked whom, by main's woke mark; the talk itself stays in the member windows.
test('a role waking an idle colleague leaves one quiet line of who asked whom, by main’s mark alone; an ordinary talk leaves none', () => {
  const woke = entry('s:room:talk:w1', 4, fe, { kind: 'role-talk', askId: 'w1', from: fe, to: be, question: '接口叫什么？', answer: null, woke: true });
  const items = live.liveItems([woke, talk('a9', fe, be, 5)]);
  assert.deepEqual(kinds(items), [['wake', 'wake:w1']], 'only the woken colleague is said, and none of the question');
  assert.deepEqual([items[0].from, items[0].to, items[0].at], [fe, be, at(4)]);
  const line = html(React.createElement(view.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(line, new RegExp('<div class="room-live is-wake" data-room-entry="wake:w1"><div class="room-wake-row">'
    + '<span class="room-wake-mark" aria-hidden="true"><svg data-icon="Bell"></svg></span>'
    + '<p class="room-wake" role="note">前端叫醒了后端来回答问题 <button type="button" class="room-wake-open">查看</button></p></div></div>'),
    'the bell stands in the avatars’ column, the line beside it');
  const css = readCss('src/features/room/room-live.css');
  assertRule(css, '.room-wake-row', { display: 'grid', 'grid-template-columns': 'var(--step-node) minmax(0, 1fr)', 'column-gap': 'var(--step-gap)' });
  assertRule(css, '.room-wake', { color: 'var(--text-2)', margin: '0 0 0 max(0px, calc(var(--reading-inset) - var(--step-lead)))' }, 'quiet grey words on the names’ edge');
  assert.doesNotMatch(line, /接口叫什么/, 'the question stays in the member windows');
  assert.ok(readCss('src/features/room/room-live.css').blocks.some(block => block.selectors.some(name => name.includes(':not(.is-current'))),
    'a small card hides it like every item not in progress');
});

// A run the lead passed through (start_role toOwner) answers the owner in the lead's place: its report is marked to the owner, and a small card shows it
// as it shows the lead's own reply, while a report to the lead stays hidden there.
test('a passed-through run’s report is marked to the owner and shows on a small card; a report to the lead does not', () => {
  const items = live.liveItems([dispatch('run-o', 'frontend', 'done', 1, { speaker: fe, endedAt: at(3), toOwner: true }), handback('run-o', 'frontend', 3),
    dispatch('run-l', 'backend', 'done', 4, { speaker: be, endedAt: at(6) }), handback('run-l', 'backend', 6)]);
  const [owner, lead] = items.map(item => html(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} })));
  assert.match(owner, /^<div class="room-live is-run is-answer" data-room-entry="run:run-o">/);
  assert.match(owner, /<div class="md">【@你】/, 'the report goes to the owner');
  const calls = { ...items[0], handback: { ...items[0].handback, mentionsOwner: true, block: { ...items[0].handback.block, summary: '@主人 选哪个？' } } };
  assert.doesNotMatch(html(React.createElement(view.RoomLiveItem, { item: calls, projectId: 'p', terminalId: 't', onError() {} })), /@你/, 'words that call the owner need no second @');
  assert.match(lead, /^<div class="room-live is-run" data-room-entry="run:run-l">/);
  assert.ok(lead.includes(toLead), 'a report to the lead keeps its mark');
  const running = live.liveItems([dispatch('run-p', 'frontend', 'running', 1, { speaker: fe, toOwner: true })]);
  assert.doesNotMatch(html(React.createElement(view.RoomLiveItem, { item: running[0], projectId: 'p', terminalId: 't', onError() {} })), /is-answer/,
    'a passed-through run still at work is not an answer yet');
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

// The owner quotes a role as a reply is quoted: the feed's one 引用 action reaches every word a role says in it (its handback, its question, its answer to the
// owner, its talk's words that call the owner), under the role's name, and the quote sent with the next message names it, so the lead or the member reads
// whose words they are.
test('a role’s handback, question, answer and words calling the owner are quoted the way the lead’s reply is, in the role’s name, and the sent quote names it', () => {
  const cards = [], picked = [];
  const MessageCard = ({ children, ...props }) => { cards.push(props); return React.createElement('div', { 'data-reading-entry': props.id }, children); };
  const spied = rendererLoader({ ...stands, './MessageMenu': { MessageCard } }, relative);
  spied('src/shared/i18n.ts').applyLanguage('zh');
  const spiedView = spied('src/features/room/RoomLive.tsx'), spiedFeed = spied('src/features/reading/ConversationFeed.tsx');
  const quote = { disabled: null, pick: (who, text) => picked.push([who, text]) };
  const items = live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, '@总指挥 按钮已完成。'),
    dispatch('run-b', 'backend', 'waiting', 2), question('run-b', 'backend', 3),
    entry('s:room:reply:r1', 7, fe, { kind: 'text', text: '用主色。' }),
    talk('a1', fe, be, 8, '叫 room.send'), { ...entry('s:room:talk:a2', 9, fe, { kind: 'role-talk', askId: 'a2', from: fe, to: be, question: '@主人 用哪个库？', answer: null }),
      mentionsOwner: true }]);
  const inserts = items.map(item => ({ key: item.key, at: item.at, node: React.createElement(spiedView.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }) }));
  renderToStaticMarkup(React.createElement(spiedFeed.ConversationDecorations.Provider, { value: { ...decorations, quote } },
    React.createElement(spiedFeed.ConversationFeed, { entries: feedEntries, agent: 'claude', projectId: 'p', live: false, onError() {}, inserts })));
  const said = cards.map(card => [card.id, card.who, card.text]);
  for (const expected of [['run:run-f:handback', '前端', '按钮已完成。'], ['run:run-b:question', '后端', '用哪种颜色？'], ['s:room:reply:r1', '前端', '用主色。'],
    ['s:room:talk:a2:question', '前端', '@主人 用哪个库？']]) assert.ok(said.some(card => JSON.stringify(card) === JSON.stringify(expected)), `${expected[0]} can be quoted`);
  assert.ok(!said.some(([id]) => id.includes('talk:a1')), 'the private talk is not in the conversation to quote');
  assert.ok(said.some(([, who, text]) => who === '总指挥' && text === '我派前端去做。'), 'the lead’s reply is quoted as before');
  const actions = new Set(cards.map(card => card.quote));
  assert.equal(actions.size, 1, 'one 引用 action for every speaker'); assert.ok([...actions][0], 'and the feed offers it');
  [...actions][0].pick('前端', '按钮已完成。');
  assert.deepEqual(picked, [['前端', '按钮已完成。']], 'the composer takes the role’s words under its name');
  const { withQuote, splitQuote, quoteExcerpt } = require('../src/features/reading/message-quote.ts');
  const sent = withQuote(quoteExcerpt(picked[0][1]), '那就合并吧', picked[0][0]);
  assert.equal(sent, '> **前端**：\n> 按钮已完成。\n\n那就合并吧');
  assert.deepEqual(splitQuote(sent), { quote: '按钮已完成。', who: '前端', rest: '那就合并吧' }, 'read back from its record, it still names the role');
  cards.length = 0;
  renderToStaticMarkup(React.createElement(spiedView.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.deepEqual(cards.map(card => card.quote), [undefined], 'outside a conversation that quotes (a split) a role’s words offer no menu');
});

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

// The lead's round as the owner saw it go wrong: the role's run was recorded (22:01) before the lead's words that sent it reached its conversation
// (22:03), so the run came first and the lead's words were drawn above it later, with the working line caught between them.
const startRole = (id, minute, runId, seat = 'frontend') => ({ id, at: at(minute), role: 'tool', tool: { kind: 'mcp', tool: 'mcp__agentrix__start_role', target: seat, done: true,
  failed: false, role: { call: 'start_role', seat, title: `${seat} 的任务` }, output: JSON.stringify({ id: runId, seat, state: 'running' }) } });
const said = (id, minute, text, role = 'assistant') => ({ id, at: at(minute), role, text, ...(role === 'user' ? { sender: { kind: 'owner' } } : { model: 'claude-opus-5-5' }) });
const runInsert = (runId, dispatchedMinute, minute, extra = {}) => ({ key: `run:${runId}`, at: at(minute), runId, dispatchedAt: at(dispatchedMinute), keep: true, room: true,
  node: React.createElement('p', { className: 'inserted' }, runId), ...extra });
const ordered = (entries, inserts, patch = {}, pattern) => {
  const html = renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: { ...decorations, anchor: undefined, ...patch } },
    React.createElement(ConversationFeed, { entries, agent: 'claude', projectId: 'p', live: !!patch.running, onError() {}, inserts },
      React.createElement('p', { className: 'after-feed' }, 'pending'))));
  return { html, order: [...html.matchAll(pattern)].map(match => match[0].replace(/[<>]/g, '')) };
};

test('a run the lead sends in its round waits while the lead still works, then comes under the lead’s words that sent it', () => {
  const entries = [said('u1', 0, '做一个按钮', 'user'), said('a1', 3, '我派前端去做。'), startRole('t1', 3, 'run-f')];
  const words = /做一个按钮|我派前端去做|>run-f<|正在思考|pending/g, status = React.createElement('p', null, '正在思考');
  const working = ordered(entries, [runInsert('run-f', 1, 1)], { running: true, status }, words);
  assert.deepEqual(working.order, ['做一个按钮', '我派前端去做', '正在思考', 'pending'], 'while the lead works its new run is not drawn yet');
  const done = ordered(entries, [runInsert('run-f', 1, 1)], { running: false }, words);
  assert.deepEqual(done.order, ['做一个按钮', '我派前端去做', 'run-f', 'pending'], 'once it stops, the run comes under the words that sent it');
});

test('a run recorded before the lead’s words that sent it, by a replay or a race, is never drawn above them', () => {
  const words = /做一个按钮|我派前端去做|>run-[a-z]+<|进展如何|还在做/g;
  const plain = [said('u1', 0, '做一个按钮', 'user'), said('a1', 3, '我派前端去做。'), said('u2', 5, '进展如何？', 'user'), said('a2', 6, '还在做。')];
  assert.deepEqual(ordered(plain, [runInsert('run-f', 1, 1)], {}, words).order, ['做一个按钮', '我派前端去做', 'run-f', '进展如何', '还在做'],
    'no start_role on record: the turn opened before it was sent is the one that sent it');
  const started = [plain[0], plain[1], startRole('t1', 3, 'run-s'), ...plain.slice(2)];
  const skewed = { ...runInsert('run-s', -1, -1) };
  assert.deepEqual(ordered(started, [skewed], {}, words).order, ['做一个按钮', '我派前端去做', 'run-s', '进展如何', '还在做'],
    'its start_role names the turn that sent it, even when its clock says before the owner asked');
  const later = runInsert('run-f', 1, 7);
  assert.deepEqual(ordered(plain, [later], {}, words).order, ['做一个按钮', '我派前端去做', '进展如何', '还在做', 'run-f'], 'a later handback still goes by its time');
});

test('a replayed run is drawn before the lead’s turn that main’s notice of its end opened, as live, even when the replay’s clocks put that turn first', () => {
  // Round 11 (an SSH Antigravity lead, relaunched): the role handed back at 12:26:08; the lead's reply to it was replayed at a time not after it.
  const notice = { id: 'n1', at: at(4), role: 'user', internal: true, sender: { kind: 'system' }, text: '[Agentrix] 审查 (run-r) · handed back\n\nok' };
  const entries = [said('u1', 0, '请让审查角色只回复 ok', 'user'), startRole('t1', 2, 'run-r', 'review'), said('a1', 2, '@审查 请直接只回复 ok'),
    notice, said('a2', 4, '审查角色的原样回复为：ok')];
  const words = /请让审查角色|@审查 请直接|>run-r<|审查角色的原样回复为/g;
  assert.deepEqual(ordered(entries, [runInsert('run-r', 2, 5)], {}, words).order,
    ['请让审查角色', '@审查 请直接', 'run-r', '审查角色的原样回复为'], 'the role’s hand-back line comes before the lead’s answer to it');
  assert.deepEqual(ordered(entries, [runInsert('run-other', 2, 5)], {}, /请让审查角色|@审查 请直接|>run-other<|审查角色的原样回复为/g).order,
    ['请让审查角色', '@审查 请直接', '审查角色的原样回复为', 'run-other'], 'another run still goes by its time');
});

test('a role waiting on the owner, the owner’s @角色 message and a run of an earlier round show at once while the lead works', () => {
  const entries = [said('u1', 0, '做一个按钮', 'user'), said('a1', 1, '我派前端去做。'), startRole('t1', 1, 'run-old'),
    said('u2', 5, '再加个测试', 'user'), said('a2', 6, '我派测试去做。'), startRole('t2', 6, 'run-new', 'test'), startRole('t3', 6, 'run-ask', 'designer')];
  const owner = { key: 's:room:m1', at: at(7), room: true, node: React.createElement('p', null, '@前端 顺便改颜色') };
  const inserts = [runInsert('run-old', 1, 7), runInsert('run-new', 6, 7), runInsert('run-ask', 6, 7, { urgent: true }), owner];
  const { order } = ordered(entries, inserts, { running: true, status: React.createElement('p', null, '正在思考') }, /我派测试去做|>run-[a-z]+<|顺便改颜色|正在思考/g);
  assert.deepEqual(order, ['我派测试去做', 'run-old', 'run-ask', '顺便改颜色', '正在思考'],
    'the earlier round’s handback, the question for the owner and the owner’s own message are drawn; only this round’s new run waits');
});

test('with the room’s items under the newest turn, the working line is drawn after them and once; a message waiting for the lead stays under it', () => {
  const status = React.createElement('p', { className: 'working' }, '正在思考');
  const queued = { key: 'pending:q', at: at(9), keep: true, node: React.createElement('p', null, 'queued-for-lead') };
  const { html, order } = ordered(feedEntries, [{ ...marker('late', 7), room: true }, queued], { running: true, status }, /还在做|>late<|正在思考|queued-for-lead|pending/g);
  assert.deepEqual(order, ['还在做', 'late', '正在思考', 'queued-for-lead', 'pending']);
  assert.equal((html.match(/正在思考/g) ?? []).length, 1, 'the turn leaves it out');
  assert.match(html, /<div class="reading-step is-agent is-claude is-running is-latest"><span class="reading-node"[^>]*>.*?<\/span><div class="reading-step-body">.*?<p class="working">正在思考/s,
    'in the lead’s name, as the running step');
  const alone = ordered(feedEntries, [{ ...marker('early', 2), room: true }, queued], { running: true, status }, />early<|还在做|正在思考|queued-for-lead|pending/g);
  assert.deepEqual(alone.order, ['early', '还在做', '正在思考', 'queued-for-lead', 'pending'], 'nothing of the room under the turn: the line stays in it');
  assert.equal((alone.html.match(/总指挥/g) ?? []).length, (feed([]).match(/总指挥/g) ?? []).length, 'no step of its own in the lead’s name');
});

test('the room hands a run the lead sent with its id, when it was sent and whether it waits on the owner', () => {
  const pushed = [];
  globalThis.window = { agentrix: { room: { onEntries: listener => { pushed.push(listener); return () => {}; } } } };
  const hooks = { ...React, useEffect: run => run(), useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
  const scoped = rendererLoader({ ...stands, react: hooks }, relative);
  try {
    const { useRoomInserts } = scoped('src/features/room/RoomLive.tsx');
    useRoomInserts('p', 't', () => {});
    pushed[0]({ projectId: 'p', terminalId: 't', entries: [dispatch('run-f', 'frontend', 'waiting', 1), question('run-f', 'frontend', 3),
      dispatch('run-b', 'backend', 'running', 2), entry('s:room:m1', 4, { kind: 'owner' }, { kind: 'text', text: '@前端 改颜色' }, { targets: [{ seat: 'frontend' }] })] });
    const fields = useRoomInserts('p', 't', () => {}).map(({ key, runId, dispatchedAt, urgent }) => [key, runId, dispatchedAt, urgent]);
    assert.deepEqual(fields, [['run:run-b', 'run-b', at(2), false], ['run:run-f', 'run-f', at(1), true], ['s:room:m1', undefined, undefined, undefined]]);
    assert.ok(useRoomInserts('p', 't', () => {}).every(insert => insert.room), 'all of it is the room’s, which the working line goes under');
  } finally { delete globalThis.window; }
});

// A message sent to the lead while it worked waits in its queue (17:33); the owner then @-mentions 测试 (17:34) and 测试 answers (17:35). The waiting
// message is placed by when it was sent, as the room's items are, so it stays above what was said after it; the working line stays last.
test('a message queued while the lead works stays above what came after it: 17:33 before 17:34 @测试 and its answer, the working line last', () => {
  const { PendingPromptEntries, withRoomSent } = load('src/features/reading/PendingPromptEntries.tsx');
  const clock = minute => new Date(2026, 10, 30, 17, minute).getTime();
  const entries = [{ id: 'u1', at: clock(30), role: 'user', text: '先做登录页', sender: { kind: 'owner' } },
    { id: 'a1', at: clock(31), role: 'assistant', text: '正在做登录页。', model: 'claude-opus-5-5' }];
  const waiting = at => ({ id: `q${at}`, role: 'user', text: '@总指挥 顺便加个记住我', at: clock(at), sending: false });
  // As both views make them: one insert per waiting message, kept out of the earlier pages.
  const pending = prompt => ({ key: `pending:${prompt.id}`, at: prompt.at, keep: true,
    node: React.createElement(PendingPromptEntries, { prompts: [prompt], queued: () => true, lead: '总指挥' }) });
  const answer = live.liveItems([{ ...entry('s:room:reply:t1', 0, role('tester', 'run-t'), { kind: 'text', text: '登录测试全部通过。' }), at: clock(35) }]);
  const room = withRoomSent(answer.map(item => ({ key: item.key, at: item.at, node: React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }) })),
    [{ messageId: 'm1', at: clock(34), text: '跑一下登录测试', to: ['测试'], state: 'answered', deliveries: [{ name: '测试', status: 'delivered' }] }]);
  const drawn = (inserts, start = 0) => renderToStaticMarkup(React.createElement(ConversationDecorations.Provider, { value: { ...decorations, start, anchor: undefined, running: true } },
    React.createElement(ConversationFeed, { entries, agent: 'claude', projectId: 'p', live: true, onError() {}, inserts }, React.createElement('p', { className: 'after-feed' }, '正在思考'))));
  // The view hands the room's items first and the waiting messages after them; the time alone decides.
  const html = drawn([...room, pending(waiting(33))]);
  const order = [...html.matchAll(/先做登录页|正在做登录页|顺便加个记住我|跑一下登录测试|登录测试全部通过|正在思考/g)].map(match => match[0]);
  assert.deepEqual(order, ['先做登录页', '正在做登录页', '顺便加个记住我', '跑一下登录测试', '登录测试全部通过', '正在思考']);
  assert.match(html, /reading-pending is-queued"><p class="is-folded"><span class="reading-room-to"><span class="reading-room-mark">@总指挥<\/span><\/span> 顺便加个记住我<\/p>/,
    'the lead’s mark the box showed is drawn as a mark before the words');
  assert.match(html, /<span class="reading-room-mark">@测试<\/span><\/span> 跑一下登录测试/);
  // With earlier pages not shown, a waiting message older than the shown part is still drawn: it may need the owner. A room item that old waits with them.
  const paged = drawn([{ ...marker('older-room', 0), at: clock(29) }, pending(waiting(29))], 1);
  assert.match(paged, /顺便加个记住我/); assert.doesNotMatch(paged, />older-room</);
});

// A message queued at 22:08 waits behind a reply whose turn the feed dates 22:09 (a turn opened after it was sent): by its time it would go above that
// reply. Pending, it stays after the last turn, among the room's items there by time, and the paged view still keeps it.
test('a pending message sent before a newer reply’s turn stays under that reply, ordered by time with the room’s items after the last turn', () => {
  const entries = [...feedEntries, said('u3', 9, '另一个窗口发的', 'user'), said('a3', 10, '新的回复')];
  const waiting = { key: 'pending:q', at: at(8), keep: true, pending: true, node: React.createElement('p', null, 'queued-for-lead') };
  const room = [{ ...marker('early-room', 7), room: true }, { ...marker('late-room', 11), room: true }];
  const words = /还在做|early-room|另一个窗口发的|新的回复|queued-for-lead|late-room|正在思考/g, status = React.createElement('p', null, '正在思考');
  assert.deepEqual(ordered(entries, [...room, waiting], { running: true, status }, words).order,
    ['还在做', 'early-room', '另一个窗口发的', '新的回复', 'queued-for-lead', 'late-room', '正在思考']);
  assert.deepEqual(ordered(entries, [{ ...waiting, pending: false }], {}, words).order, ['还在做', 'queued-for-lead', '另一个窗口发的', '新的回复'],
    'an item that is not pending still goes by its time');
  assert.match(ordered(entries, [waiting], { start: 4 }, words).html, /queued-for-lead/, 'kept with earlier pages hidden');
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

test('a small card shows only the newest item in progress, and nothing of the room expands a project or raises a notice', t => {
  const css = readCss('src/features/room/room-live.css');
  assertRule(css, '.project-panel:not(.is-focused) .room-live:not(.is-current, .is-answer)', { display: 'none' });
  assertRule(css,'.project-panel:not(.is-focused) .room-live.is-run :is(.room-run-said, .room-question)', { display: 'none' });
  assert.ok(!css.blocks.some(block => block.selectors.some(name => /\.room-(dispatch|tag|order)\b/.test(name))),'no rule is left for the removed state button, tag and dispatch bubble');

  const forbidden = [], pushed = [], events = [];
  const trapStorage = name => new Proxy({}, {
    get(_target, prop) { forbidden.push(`${name}.${String(prop)}`); return () => null; },
    set(_target, prop) { forbidden.push(`${name}.${String(prop)}`); return true; },
  });
  const roomBridge = new Proxy({ onEntries: listener => { pushed.push(listener); return () => {}; } }, {
    get(target, prop) { if (prop in target) return target[prop]; if (prop !== 'entries') forbidden.push(`agentrix.room.${String(prop)}`); return undefined; },
  });
  const agentrixBridge = new Proxy({ room: roomBridge, onRunSteps: () => () => {} }, {
    get(target, prop) { if (prop in target) return target[prop]; forbidden.push(`agentrix.${String(prop)}`); return () => {}; },
  });
  const saved = ['window', 'Notification', 'localStorage', 'sessionStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  globalThis.window = { agentrix: agentrixBridge, dispatchEvent: event => events.push(event) };
  globalThis.Notification = function ForbiddenNotification() { forbidden.push('Notification'); };
  globalThis.localStorage = trapStorage('localStorage');
  globalThis.sessionStorage = trapStorage('sessionStorage');
  t.after(() => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });

  const renderer = miniRenderer();
  const scoped = rendererLoader({ ...stands, react: renderer.hooks }, relative);
  scoped('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomLiveSource } = scoped('src/features/room/RoomLive.tsx');
  let latestInserts = [];
  const sub = renderer.mount(React.createElement(RoomLiveSource, { projectId: 'p', terminalId: 't', onError() {}, onInserts: next => { latestInserts = next; } }));
  pushed[0]({
    projectId: 'p', terminalId: 't',
    entries: [
      dispatch('run-done', 'frontend', 'done', 0, { speaker: fe, endedAt: at(1) }), handback('run-done', 'frontend', 1),
      dispatch('run-work', 'backend', 'running', 2, { speaker: be }),
      dispatch('run-wait', 'designer', 'waiting', 3), question('run-wait', 'designer', 3),
      entry('s:room:m1', 4, { kind: 'owner' }, { kind: 'text', text: '@前端 检查样式' }, { targets: [{ seat: 'frontend' }] }),
      entry('s:room:r1', 5, fe, { kind: 'text', text: '样式已确认。' }, { replyTo: { entryId: 's:room:m1', excerpt: '@前端 检查样式' } }),
    ],
  });
  const liveRoot = renderer.mount(React.createElement(RoomLiveSource, { projectId: 'p', terminalId: 't', onError() {}, onInserts: next => { latestInserts = next; } }));
  const cards = renderer.mount(latestInserts.map(insert => insert.node));
  t.after(() => { renderer.unmount(cards); renderer.unmount(liveRoot); renderer.unmount(sub); });

  const roomButtons = renderer.hosts(cards).filter(node => node.tag === 'button'
    && ['room-run-line', 'reading-step-label room-who', 'button small'].includes(node.props.className));
  assert.ok(roomButtons.length >= 3, 'renders and exercises all interactive room controls');
  assert.deepEqual(events.splice(0).filter(event => event.type !== 'agentrix:runs-known'), [], 'drawing them tells the window whose each run is, and nothing else');
  for (const button of roomButtons) button.props.onClick?.({ currentTarget: button });
  assert.deepEqual(forbidden, [], 'room modules never expand a project, raise a notification, write to a terminal, or touch browser storage');
  assert.ok(events.length === roomButtons.length && events.every(event => event.type === 'agentrix:member-window'),
    'every room button only opens the member window');
});

// React's rule in small: each function component keeps its own hooks, a state change draws that component (and what it returns) again and nothing
// above or beside it, and every drawing is counted by component name. Host elements stay a tree the test can search and click.
function miniRenderer() {
  const draws = [];
  let current = null;
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const slot = (make) => { const index = current.cursor++; if (!(index in current.slots)) current.slots[index] = make(); return [current, index]; };
  const effect = (run, deps) => {
    const [inst, index] = slot(() => ({ deps: undefined, cleanup: null, fresh: true }));
    const held = inst.slots[index];
    if (held.fresh || !deps || !same(deps, held.deps)) inst.pending.push(() => { held.cleanup?.(); held.cleanup = run() ?? null; held.deps = deps; held.fresh = false; });
  };
  const hooks = { ...React,
    useState(initial) {
      const [inst, index] = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [inst.slots[index].value, next => {
        const value = typeof next === 'function' ? next(inst.slots[index].value) : next;
        if (Object.is(value, inst.slots[index].value)) return;
        inst.slots[index].value = value; draw(inst);
      }];
    },
    useMemo(make, deps) {
      const [inst, index] = slot(() => ({ deps: null })), held = inst.slots[index];
      if (!same(deps, held.deps)) Object.assign(held, { value: make(), deps });
      return held.value;
    },
    useCallback(callback, deps) { return hooks.useMemo(() => callback, deps); },
    useRef(initial) { const [inst, index] = slot(() => ({ current: initial })); return inst.slots[index]; },
    useId() { const [inst, index] = slot(() => `id-${Math.random()}`); return inst.slots[index]; },
    useContext: context => context._currentValue, useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useEffect: effect, useLayoutEffect: effect,
  };
  const unmount = node => {
    if (Array.isArray(node)) return node.forEach(unmount);
    if (node?.inst) { unmount(node.inst.out); for (const held of node.inst.slots) held?.cleanup?.(); }
    else if (node?.children) unmount(node.children);
  };
  function draw(inst) {
    if (inst.out !== undefined) unmount(inst.out);
    const outer = current;
    current = inst; inst.cursor = 0; inst.pending = [];
    draws.push(inst.type.name);
    const element = inst.type(inst.props);
    current = outer;
    inst.out = mount(element);
    for (const run of inst.pending) run();
  }
  function mount(element) {
    if (Array.isArray(element)) return element.map(mount);
    if (element == null || typeof element === 'boolean') return null;
    if (typeof element !== 'object') return String(element);
    const { type, props } = element;
    if (typeof type === 'string') return { tag: type, props, children: mount(props.children) };
    const render = typeof type === 'function' ? type : type.$$typeof === Symbol.for('react.memo') ? type.type
      : type.$$typeof === Symbol.for('react.forward_ref') ? Object.defineProperty(next => type.render(next, null), 'name', { value: type.render.name }) : null;
    if (!render) return mount(props.children);
    const inst = { type: render, props, slots: [], pending: [], cursor: 0, out: undefined };
    draw(inst);
    return { inst };
  }
  const hosts = (node, found = []) => {
    if (Array.isArray(node)) node.forEach(child => hosts(child, found));
    else if (node?.inst) hosts(node.inst.out, found);
    else if (node?.tag) { found.push(node); hosts(node.children, found); }
    return found;
  };
  const text = node => Array.isArray(node) ? node.map(text).join('') : typeof node === 'string' ? node : node?.inst ? text(node.inst.out) : node?.children ? text(node.children) : '';
  return { hooks, draws, mount, hosts, text, unmount };
}

// The renderer's window: the bridge's run-steps listeners, and the window events the room sends.
function roomWindow(t) {
  const listeners = new Set(), events = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { agentrix: { onRunSteps: listener => { listeners.add(listener); return () => listeners.delete(listener); } }, dispatchEvent: event => events.push(event) };
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete globalThis.window; });
  return { listeners, events, push: change => [...listeners].forEach(listener => listener(change)) };
}
function drawnRoom(t, items) {
  const renderer = miniRenderer();
  const { './useNow': _clock, ...rest } = stands;
  const scoped = rendererLoader({ ...rest, react: renderer.hooks }, relative);
  scoped('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomLiveItem } = scoped('src/features/room/RoomLive.tsx');
  const root = renderer.mount(items.map(item => React.createElement(RoomLiveItem, { key: item.key, item, projectId: 'p', onError() {} })));
  t.after(() => renderer.unmount(root));
  const button = match => renderer.hosts(root).find(node => node.tag === 'button' && match(node));
  return { ...renderer, root, button };
}

test('the role’s name on its own message, its line at work and 去确认 each open the member window on that run, by the window event', t => {
  const room = roomWindow(t);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: at(1) + 42000 });
  const items = live.liveItems([dispatch('run-f', 'frontend', 'done', 0, { speaker: fe, endedAt: at(1) }), handback('run-f', 'frontend', 1),
    dispatch('run-b', 'backend', 'running', 1, { speaker: be }), dispatch('run-d', 'designer', 'waiting', 1), question('run-d', 'designer', 1)]);
  const view = drawnRoom(t, items);
  const opened = () => room.events.splice(0).map(event => [event.type, { ...event.detail, trigger: event.detail.trigger.tag }]);
  const click = node => node.props.onClick({ currentTarget: node });
  click(view.button(node => node.props.className === 'reading-step-label room-who'));
  assert.deepEqual(opened(), [['agentrix:member-window', { projectId: 'p', seat: 'frontend', runId: 'run-f', trigger: 'button' }]], 'the handback’s name opens its run');
  const line = view.button(node => node.props.className === 'room-run-line' && view.text(node).includes('backend 的任务'));
  assert.equal(line.props.title, '查看进度');
  click(line);
  assert.deepEqual(opened(), [['agentrix:member-window', { projectId: 'p', seat: 'backend', runId: 'run-b', trigger: 'button' }]], 'the line opens and selects its run');
  click(view.button(node => view.text(node) === '去确认'));
  assert.deepEqual(opened(), [['agentrix:member-window', { projectId: 'p', seat: 'designer', runId: 'run-d', trigger: 'button' }]], '去确认 opens the waiting run');
  const trigger = view.button(node => node.props.className === 'room-run-line');
  trigger.props.onClick({ currentTarget: trigger });
  assert.equal(room.events[0].detail.trigger, trigger, 'focus goes back to the very button that opened it');
});

test('a run stopped when the SSH connection went away says so, and its 查看 opens the member window on that run, as a finished run’s name does', t => {
  const room = roomWindow(t);
  const stopped = dispatch('run-s', 'frontend', 'stopped', 1, { speaker: fe, title: '原生对话界面', endedAt: at(1) + 6000 });
  const stop = entry('s:room:stop:run-s', 2, fe, { kind: 'run-stop', runId: 'run-s', seat: 'frontend', title: '原生对话界面', by: 'connection',
    startedAt: at(1), endedAt: at(1) + 6000, changedFiles: 0 });
  const view = drawnRoom(t, live.liveItems([stopped, stop]));
  const open = view.button(node => view.text(node) === '查看');
  assert.match(view.text(view.root), /前端的任务「原生对话界面」因 SSH 连接断开而在远端停止 · 已用时 0:06/);
  open.props.onClick({ currentTarget: open });
  assert.deepEqual(room.events.map(event => [event.type, event.detail.seat, event.detail.runId]), [['agentrix:member-window', 'frontend', 'run-s']]);
});

test('a role’s line at work alone redraws on its clock and on its own run’s steps: no other round of the conversation draws again', t => {
  const room = roomWindow(t);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: at(1) + 42000 });
  const owner = entry('s:room:m1', 0, { kind: 'owner' }, { kind: 'text', text: '@前端 做按钮' }, { targets: [{ seat: 'frontend' }] });
  const items = live.liveItems([owner, dispatch('run-f', 'frontend', 'done', 0, { speaker: fe, endedAt: at(1) }), handback('run-f', 'frontend', 1),
    dispatch('run-b', 'backend', 'running', 1, { speaker: be })]);
  const view = drawnRoom(t, items);
  const line = () => view.text(view.button(node => node.props.className === 'room-run-line'));
  assert.equal(line(), '正在处理 backend 的任务0:42');
  const drawn = () => view.draws.splice(0).filter(name => name !== 'Dot');
  drawn();
  t.mock.timers.tick(1000);
  assert.deepEqual(drawn(), ['RunLine'], 'a second’s tick draws the line alone');
  assert.equal(line(), '正在处理 backend 的任务0:43');
  room.push({ runId: 'run-f', revision: 3, current: 'edit' });
  assert.deepEqual(drawn(), [], 'a push for another run draws nothing');
  room.push({ runId: 'run-b', revision: 1, current: 'check' });
  assert.deepEqual(drawn(), ['RunLine'], 'its own run’s new phase draws the line alone');
  assert.equal(line(), '正在处理 backend 的任务·跑检查0:43');
  room.push({ runId: 'run-b', revision: 2, current: 'check' });
  assert.deepEqual(drawn(), [], 'the same phase again draws nothing');
  assert.equal(room.listeners.size, 1, 'only the line at work listens for steps');
  // A run that ended, or one that waits on the owner, holds no clock: time passing draws nothing.
  const quiet = drawnRoom(t, live.liveItems([dispatch('run-f', 'frontend', 'done', 0, { speaker: fe, endedAt: at(1) }), handback('run-f', 'frontend', 1),
    dispatch('run-d', 'designer', 'waiting', 1), question('run-d', 'designer', 1)]));
  quiet.draws.length = 0;
  t.mock.timers.tick(5000);
  assert.deepEqual(quiet.draws, [], 'no timer without a run at work');
});

// A temporary replica (seat-rules.mjs, <seat>#2..#4) is its own voice in the room: its base role's translated name with its number.
test('a temporary replica speaks as 后端 #2: its line and report stand apart from 后端’s, and its talk names it so', () => {
  const be2 = role('backend#2', 'run-b2');
  const items = live.liveItems([dispatch('run-b', 'backend', 'running', 1, { speaker: be }),
    dispatch('run-b2', 'backend#2', 'done', 2, { speaker: be2, endedAt: at(3) }), handback('run-b2', 'backend#2', 3)]);
  assert.deepEqual(items.map(item => [item.key, steps(drawRun(item))[0][0]]).sort(), [['run:run-b', '后端'], ['run:run-b2', '后端 #2']]);
  const [message] = live.runTalk([talk('a1', fe, be2, 1)], 'run-f');
  assert.ok(drawTalk(message).includes(atMark('后端 #2')), 'the talk @ names the replica by its number');
  const gone = { ...role('x-old#2', 'run-old'), seatName: '旧角色 #2' };
  const [goneMsg] = live.runTalk([talk('a2', fe, gone, 2)], 'run-f');
  assert.ok(drawTalk(goneMsg).includes(atMark('旧角色 #2')), 'a recorded replica name from main is not numbered twice');
  assert.ok(!drawTalk(goneMsg).includes('#2 #2'));
});
