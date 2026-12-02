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
const stands = {
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
  './useNow': { useNow: () => at(10) },
};
const relative = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const load = rendererLoader(stands, relative);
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
// A handback goes to the lead: "@总指挥" (the team's name for it) hangs before its words as a message's @ marks do, once even when the role wrote it.
const toLead = '<span class="reading-room-to"><span class="reading-room-mark">@总指挥</span></span>';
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

test('the role’s line, question and own message stay under its name; a run that ended with nothing handed back says how it ended and how long it took', () => {
  const sent = role('backend', 'run-b');
  const waiting = drawRun(live.liveItems([dispatch('run-b', 'backend', 'waiting', 1, { speaker: sent }), question('run-b', 'backend', 3)])[0]);
  assert.match(waiting.split('reading-step-label">后端')[1], /room-run-dot is-waiting.*等你确认<\/span> backend 的任务<\/span><\/button>.*用哪种颜色？.*去确认/s,
    'waiting: the line says so with no clock, the question under it');
  assert.doesNotMatch(waiting, /room-run-clock|收到，开始处理。/);
  const back = drawRun(live.liveItems([dispatch('run-b', 'backend', 'done', 1, { speaker: sent, endedAt: at(4) }), handback('run-b', 'backend', 4)])[0]);
  assert.deepEqual(steps(back), [['后端', 'GPT-6.2-Sol']], 'the role’s message keeps its name and model in its head');
  assert.match(back, new RegExp('<div class="reading-step-head"><button type="button" class="reading-step-label room-who" title="查看过程">后端</button>'
    + '<span class="reading-step-model"[^>]*>[^<]*</span><time [^>]*>22:04</time></div>'), 'its name is a button in the head, then its model and time');
  assert.match(back.split('room-who')[1], /已完成按钮。.*改动 3 个文件.*检查通过 5 失败 1.*用时 3:00/s);
  assert.doesNotMatch(back, /room-run-line|room-dispatch|已交回|可写/, 'a run that ended is no line and no state button');
  for (const [state, said] of [['failed', '执行失败。'], ['stopped', '已停止。'], ['done', '已完成。']]) {
    const ended = drawRun(live.liveItems([dispatch('run-b', 'backend', state, 1, { speaker: sent, endedAt: at(2) })])[0]);
    assert.match(ended.split('room-who')[1], new RegExp(`<p class="room-run-said">${said}</p><p class="room-handback-facts"><span>用时 1:00</span></p>`), state);
    assert.equal(/reading-step is-agent is-codex is-failed/.test(ended), state === 'failed', `${state}: only a failed run marks its node`);
  }
  const old = drawRun(live.liveItems([dispatch('run-b', 'backend', 'running')])[0]);
  assert.deepEqual(steps(old), [['后端', null]], 'an older record without the role is named by its seat, with no model');
  assert.match(old, /data-icon="Robot"/);
});

test('a role’s question speaks as the role, plainly and with a way to answer; its handback is whole with the counts, never folded', () => {
  const items = live.liveItems([dispatch('run-f', 'frontend', 'waiting'), question('run-f', 'frontend', 3)]);
  const asked = html(React.createElement(view.RoomLiveItem, { item: items[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(asked, /data-agent-brand="openai"|agent-brand/);
  assert.match(asked, /reading-step-label">前端</);
  assert.match(asked, /用哪种颜色？/);
  assert.match(asked, /<button type="button" class="button small">去确认<\/button>/);
  assert.doesNotMatch(asked, /role="dialog"|role="alertdialog"/, 'no popup');
  const lead = live.liveItems([dispatch('run-f', 'frontend', 'waiting'), question('run-f', 'frontend', 3, 'lead')]);
  assert.match(html(React.createElement(view.RoomLiveItem, { item: lead[0], projectId: 'p', terminalId: 't', onError() {} })), /等总指挥回答/);
  const long = Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 行结论`).join('\n');
  const back = live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, long)]);
  const card = html(React.createElement(view.RoomLiveItem, { item: back[0], projectId: 'p', terminalId: 't', onError() {} }));
  assert.match(card, /<p class="room-handback-facts"><span>改动 3 个文件<\/span><span><i[^>]*>·<\/i><span class="has-failed">检查通过 5 失败 1<\/span><\/span><\/p>/,
    'one quiet line of facts under the summary; only the failed checks are red');
  assert.match(card, /<div data-reading-entry="run:run-f:handback" class="room-handback-summary">/, 'a long handback is not folded');
  assert.match(card, /第 8 行结论/, 'its last line is shown');
  assert.doesNotMatch(card, /is-folded|展开|收起|aria-expanded/, 'no fold and no button to open or close it');
  assert.doesNotMatch(card, /打开分屏/, 'no split to open');
  assert.equal((card.match(/<button /g) ?? []).length, 1, 'the role’s name is the one button: it opens the member window on this run');
});

test('a handback, a question and the roles’ talk are laid out as Markdown, never as one plain paragraph; a handback is shown whole', () => {
  const summary = ['## 前端改动摘要', '- 改了 `<section>`', '- 第二条', '- 第三条'].join('\n'), ask = ['## 选哪种？', '- `<section>`'].join('\n');
  const md = text => `<div class="md">${text.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>`;
  const draw = item => html(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));
  const back = draw(live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, summary)])[0]);
  const summaryCard = text => `<div data-reading-entry="run:run-f:handback" class="room-handback-summary"><div class="room-handback-to">${toLead}${md(text)}</div></div>`;
  assert.ok(back.includes(summaryCard(summary)), 'the summary goes to Markdown whole, not folded');
  assert.doesNotMatch(back, /<p[^>]*>## 前端改动摘要/, 'no raw heading in a paragraph');
  const short = draw(live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, '**已完成**')])[0]);
  assert.ok(short.includes(summaryCard('**已完成**')), 'a short summary is not folded');
  const asked = { ...question('run-f', 'frontend', 3), blocks: [{ kind: 'role-question', runId: 'run-f', text: ask, awaiting: 'owner' }] };
  const card = draw(live.liveItems([dispatch('run-f', 'frontend', 'waiting'), asked])[0]);
  assert.ok(card.includes(`<div data-reading-entry="run:run-f:question" class="room-question-body">${md(ask)}</div>`), 'the question goes to Markdown');
  assert.doesNotMatch(card, /<p>## 选哪种/, 'no raw question in a paragraph');
  const css = readCss('src/features/room/room-live.css');
  assert.ok(!css.blocks.some(block => block.selectors.some(name => name.includes('.room-handback-summary.is-folded'))), 'no fold rule is left for the handback');
  assertRule(css, '.room-talk-line', { display: 'flex' });
});

test('a handback opens with the lead’s @ mark by the team’s name, never twice when its words already open with it', () => {
  const draw = (summary, seats = team) => {
    const saved = team; team = seats;
    try { return html(React.createElement(view.RoomLiveItem, { item: live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, summary)])[0],
      projectId: 'p', terminalId: 't', onError() {} })); } finally { team = saved; }
  };
  const marks = card => (card.match(/@总指挥|@Orchestrator|@指挥官/g) ?? []).length;
  const plain = draw('按钮已完成。');
  assert.ok(plain.includes(`<div class="room-handback-to">${toLead}<div class="md">按钮已完成。</div></div>`), 'the mark hangs before the words');
  assert.equal(marks(plain), 1);
  for (const own of ['@总指挥 按钮已完成。', '  @总指挥：按钮已完成。', '@Orchestrator, 按钮已完成。']) {
    const card = draw(own);
    assert.equal(marks(card), 1, `${own}: one mark`);
    assert.ok(card.includes(`${toLead}<div class="md">按钮已完成。</div>`), `${own}: its own mark is taken off the words`);
  }
  assert.ok(draw('@总指挥们 按钮已完成。').includes('<div class="md">@总指挥们 按钮已完成。</div>'), 'another word that only begins the same stays');
  const renamed = { ...team, names: new Map([...team.names, ['lead', { name: '指挥官', custom: true }]]) };
  const custom = draw('@指挥官 按钮已完成。', renamed);
  assert.ok(custom.includes('<span class="reading-room-mark">@指挥官</span></span><div class="md">按钮已完成。</div>'), 'a renamed lead is marked by its name, once');
  assert.equal(marks(custom), 1);
  const css = readCss('src/features/room/room-live.css');
  assertRule(css, '.room-handback-to', { display: 'flex', 'align-items': 'baseline' });
  assertRule(css, '.room-handback-to > .reading-room-to', { flex: 'none' });
});

test('the roles’ talk, once its 展开 button is pressed, lays each question and answer out as Markdown; a question not yet answered says so', () => {
  // The view drawn on a useState that keeps its values between drawings, so the button's press opens the next drawing as a click would.
  const slots = [];
  let cursor = 0;
  const useState = initial => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = initial;
    return [slots[index], next => { slots[index] = next; }];
  };
  const kept = rendererLoader({ ...stands, react: { ...React, useState } }, relative);
  kept('src/shared/i18n.ts').applyLanguage('zh');
  const { RoomLiveItem } = kept('src/features/room/RoomLive.tsx');
  const [item] = live.liveItems([talk('a1', fe, be, 1, '叫 `room.send`'), talk('a2', fe, be, 2)]);
  const props = { item, projectId: 'p', terminalId: 't', onError() {} };
  const talkEntry = walk(RoomLiveItem(props)).find(node => typeof node.type === 'function' && node.props.item === item);
  const draw = () => { cursor = 0; return html(React.createElement(RoomLiveItem, props)); };
  assert.doesNotMatch(draw(), /接口叫什么/, 'folded before the press');
  cursor = 0;
  walk(talkEntry.type(talkEntry.props)).find(node => node.type === 'button').props.onClick();
  const open = draw(), md = text => `<div class="md">${text}</div>`;
  assert.match(open, /aria-expanded="true"/);
  const said = (id, text) => `<div data-reading-entry="talk:${id}" class="room-talk-said">${md(text)}</div>`;
  assert.ok(open.includes(`<div class="room-talk-line"><b>问</b>${said('a1:question', '接口叫什么？')}</div>`), 'the talk’s question goes to Markdown');
  assert.ok(open.includes(`<div class="room-talk-line"><b>答</b>${said('a1:answer', '叫 `room.send`')}</div>`), 'an answer goes to Markdown');
  assert.ok(open.includes('<div class="room-talk-line"><b>答</b><p class="is-quiet">还没有回答</p></div>'), 'no answer yet is said plainly');
});

test('a picture a handback names shows as its card under the summary; a handback that names none has no cards', () => {
  const picture = 'D:/codex-home/generated_images/session-1/exec-1.png';
  const summary = ['## 信息架构与布局', '', `- [打开设计图（1536 × 1024 PNG）](<${picture}>)`, '- 第二条', '- 第三条', '- 第四条'].join('\n');
  const draw = item => html(React.createElement(view.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }));
  const back = draw(live.liveItems([dispatch('run-d', 'designer', 'done'), handback('run-d', 'designer', 6, summary)])[0]);
  const [above, after] = back.split('<div class="file-cards">');
  assert.ok(after, 'the handback carries the file cards');
  assert.match(above, /<div data-reading-entry="run:run-d:handback" class="room-handback-summary">/, 'the summary is whole above the cards');
  assert.match(after, /class="file-card is-image"/, 'an image card');
  assert.ok(after.includes(`data-reading-path="${picture}"`), 'the card asks main for the picture by the path the role named');
  assert.match(after.split('room-handback-facts')[0], /exec-1\.png/, 'the cards come before the counts');
  const plain = draw(live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, '已完成按钮。')])[0]);
  assert.doesNotMatch(plain, /file-cards/);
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
  const marks = names => names.map(name => `<span class="reading-room-mark">@${name}</span>`).join(' ');
  assert.match(bubble, new RegExp(`reading-user-quote.*上一句.*<p class="is-folded"><span class="reading-room-to">${marks(['前端', '后端', '角色'])}</span> 按钮用什么颜色？</p>`, 's'),
    'the quote above, then "@前端 @后端 @角色" before the words in one paragraph');
  assert.match(bubble, /图片已省略，文字仍然保留。/);
  const keys = sent => live.withoutSent(items, sent).map(item => item.key);
  assert.deepEqual(keys([{ messageId: 'm1', text: 'x' }]).filter(key => key.startsWith('s:room:m')), ['s:room:m2'], 'main’s record id is the message’s');
  assert.deepEqual(keys([{ messageId: null, text: '> 上一句\n\n按钮用什么颜色？' }]).filter(key => key.startsWith('s:room:m')), ['s:room:m2'], 'before main answered, by its words');
  assert.equal(keys([]).length, items.length);
  const reply = entry('s:room:reply:r1', 7, fe, { kind: 'text', text: '按钮用什么颜色？' });
  assert.deepEqual(live.withoutSent(live.liveItems([reply]), [{ messageId: null, text: '按钮用什么颜色？' }]).map(item => item.key), ['s:room:reply:r1'], 'a role’s words are never the owner’s');
  // The lead got it as well: the lead's conversation draws the one message with every mark, so the room never draws its record a second time.
  const both = { ...entry('s:room:m3', 8, { kind: 'owner' }, { kind: 'text', text: '目前还有遗留问题吗' }, { targets: [{ seat: 'test' }] }), withLead: true };
  assert.deepEqual(live.liveItems([both, owner]).filter(item => item.kind === 'say').map(item => item.key), ['s:room:m1']);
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
// owner, the roles' talk), under the role's name, and the quote sent with the next message names it, so the lead or the member reads whose words they are.
test('a role’s handback, question, answer and talk are quoted the way the lead’s reply is, in the role’s name, and the sent quote names it', () => {
  const cards = [], picked = [];
  const MessageCard = ({ children, ...props }) => { cards.push(props); return React.createElement('div', { 'data-reading-entry': props.id }, children); };
  const spied = rendererLoader({ ...stands, './MessageMenu': { MessageCard } }, relative);
  spied('src/shared/i18n.ts').applyLanguage('zh');
  const spiedView = spied('src/features/room/RoomLive.tsx'), spiedFeed = spied('src/features/reading/ConversationFeed.tsx');
  const quote = { disabled: null, pick: (who, text) => picked.push([who, text]) };
  const items = live.liveItems([dispatch('run-f', 'frontend', 'done'), handback('run-f', 'frontend', 6, '@总指挥 按钮已完成。'),
    dispatch('run-b', 'backend', 'waiting', 2), question('run-b', 'backend', 3),
    entry('s:room:reply:r1', 7, fe, { kind: 'text', text: '用主色。' }),
    talk('a1', fe, be, 8, '叫 room.send'), { ...talk('a2', fe, be, 9), mentionsOwner: true }]);
  const inserts = items.map(item => ({ key: item.key, at: item.at, node: React.createElement(spiedView.RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }) }));
  renderToStaticMarkup(React.createElement(spiedFeed.ConversationDecorations.Provider, { value: { ...decorations, quote } },
    React.createElement(spiedFeed.ConversationFeed, { entries: feedEntries, agent: 'claude', projectId: 'p', live: false, onError() {}, inserts })));
  const said = cards.map(card => [card.id, card.who, card.text]);
  for (const expected of [['run:run-f:handback', '前端', '按钮已完成。'], ['run:run-b:question', '后端', '用哪种颜色？'], ['s:room:reply:r1', '前端', '用主色。'],
    ['talk:a1:question', '前端', '接口叫什么？'], ['talk:a1:answer', '后端', '叫 room.send']]) assert.ok(said.some(card => JSON.stringify(card) === JSON.stringify(expected)), `${expected[0]} can be quoted`);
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
    [{ id: 'r1', messageId: 'm1', at: clock(34), text: '跑一下登录测试', to: ['测试'], state: 'answered', deliveries: [{ name: '测试', status: 'delivered' }] }]);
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
  const css = readCss('src/features/room/room-live.css');
  assertRule(css, '.project-panel:not(.is-focused) .room-live:not(.is-current)', { display: 'none' });
  assertRule(css,'.project-panel:not(.is-focused) .room-live.is-run :is(.room-run-said, .room-question)', { display: 'none' });
  for (const file of ['room-live.ts', 'RoomLive.tsx', 'useRoomLive.ts']) {
    assert.doesNotMatch(source(`src/features/room/${file}`), /onExpand|expandProject|notify|Notification|completion|writeTerminal|localStorage|sessionStorage/, file);
  }
  assert.ok(!css.blocks.some(block => block.selectors.some(name => /\.room-(dispatch|tag|order)\b/.test(name))),'no rule is left for the removed state button, tag and dispatch bubble');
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

test('a role’s line at work alone redraws on its clock and on its own run’s steps: no other round of the conversation draws again', t => {
  const room = roomWindow(t);
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: at(1) + 42000 });
  const owner = entry('s:room:m1', 0, { kind: 'owner' }, { kind: 'text', text: '@前端 做按钮' }, { targets: [{ seat: 'frontend' }] });
  const items = live.liveItems([owner, dispatch('run-f', 'frontend', 'done', 0, { speaker: fe, endedAt: at(1) }), handback('run-f', 'frontend', 1),
    talk('a1', fe, be, 1, '叫 room.send'), dispatch('run-b', 'backend', 'running', 1, { speaker: be })]);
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
