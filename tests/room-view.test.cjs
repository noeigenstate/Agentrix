const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');

// The room: after the orchestrator moves to another CLI, the conversations before the switch stay above the current one in the same pane,
// read-only, with one quiet switch line between them. Words and pictures only: no tool step, result card, action or notice.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
let team = { names: new Map(), conductor: false, lead: null };
let room = null;
// main's pushes of the pane's room entries since a page was read (room:entries), as the history reads them.
let live = new Map();
const load = rendererLoader({
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) },
  './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
  './useRoomHistory': { useRoomHistory: () => room, ROOM_PAGE: 20 },
}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts');
const entries = load('src/features/room/room-entries.ts');
const { createRoomLoader, RETRY_MS } = load('src/features/room/room-loader.ts');
const { RoomGroups } = load('src/features/room/RoomHistory.tsx');
const root = path.join(__dirname, '..');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');

before(() => i18n.applyLanguage('zh'));

const lead = { names: new Map([['lead', { name: '总指挥', custom: false }], ['frontend', { name: '前端', custom: false }]]), conductor: true, lead: 'lead' };
const at = minute => new Date(2026, 10, 30, 23, minute).getTime();
const agentSpeaker = (agent, model, patch = {}) => ({ kind: 'agent', role: 'lead', seatId: 'lead', seatName: '总指挥', agent, model, modelVerified: !!model, runId: null, ...patch });
const segment = (id, agent, model) => ({ id, agent, providerSessionId: `${id}-thread`, startedAt: at(0), endedAt: at(57), speaker: agentSpeaker(agent, model) });
const record = (id, minute, speaker, blocks) => ({ id, roomId: 'pane', segmentId: 's', turnId: null, at: at(minute), speaker, provenance: 'memory', blocks });
const text = words => ({ kind: 'text', text: words });
const owner = { kind: 'owner' }, unconfirmed = { kind: 'unconfirmed_input' };
const seam = (from, to, reason = 'lead-switch') => record(`switch:${to.model ?? to.agent}`, 57, { kind: 'system', source: 'switch' }, [{ kind: 'seam', reason, from, to }]);
const fable = agentSpeaker('claude', 'claude-fable-5-2'), neon = agentSpeaker('agy', 'gemini-4-neon');
const group = (entriesOf, switchAfter = seam(fable, neon), of = segment('s1', 'claude', 'claude-fable-5-2')) => ({ segment: of, entries: entriesOf, switchAfter });

test('a record becomes a conversation entry with its words and pictures only; a record of tool steps alone is left out', () => {
  const tools = { kind: 'tool-group', entries: [{ kind: 'command', label: 'Bash', status: 'done', detail: '', output: 'secret output' }] };
  assert.equal(entries.historyEntry(record('r0', 1, fable, [tools])), null);
  const reply = entries.historyEntry(record('r1', 2, fable, [text('first'), tools, text('second'),
    { kind: 'images', items: [{ status: 'ready', src: 'data:image/png;base64,AA', generated: { path: '/p/a.png', prompt: 'a cat' } }] }]));
  assert.deepEqual(reply, { id: 'r1', at: at(2), role: 'assistant', text: 'first\n\nsecond', images: ['data:image/png;base64,AA'],
    generated: { path: '/p/a.png', prompt: 'a cat' }, model: 'claude-fable-5-2' });
  const asked = entries.historyEntry(record('r2', 3, owner, [text('please'), { kind: 'images', items: [], omitted: true }]));
  assert.deepEqual(asked, { id: 'r2', at: at(3), role: 'user', text: 'please', sender: { kind: 'owner' }, imagesOmitted: true });
  assert.equal(entries.historyEntry(record('r3', 4, agentSpeaker('codex', null), [text('x')])).model, undefined, 'a model main did not verify is not named');
});

test('a segment reads as feeds by speaker: the owner joins the feed, an input of unknown origin stands alone, a role speaks in its own feed, and the switch line ends it', () => {
  const role = agentSpeaker('codex', 'gpt-6.2-sol', { role: 'role', seatId: 'frontend', seatName: '前端' });
  const parts = entries.segmentParts(group([
    record('u1', 1, owner, [text('ask')]), record('a1', 2, fable, [text('answer')]),
    record('x1', 3, unconfirmed, [text('typed somewhere')]),
    record('a2', 4, agentSpeaker('claude', null), [text('again')]), record('f1', 5, role, [text('role result')]),
    record('t1', 6, fable, [{ kind: 'tool-group', entries: [] }]),
  ]));
  assert.deepEqual(parts.map(part => [part.kind, part.kind === 'feed' ? part.entries.map(entry => entry.id) : part.kind === 'unconfirmed' ? part.entry.id : part.seam.reason]),
    [['feed', ['u1', 'a1']], ['unconfirmed', 'x1'], ['feed', ['a2']], ['feed', ['f1']], ['seam', 'lead-switch']]);
  assert.deepEqual(parts.map(part => part.kind === 'feed' ? [part.agent, part.role, part.model] : null).filter(Boolean),
    [['claude', 'lead', 'claude-fable-5-2'], ['claude', 'lead', 'claude-fable-5-2'], ['codex', 'role', 'gpt-6.2-sol']],
    'the lead without a model of its own speaks with the segment’s verified one');
  const unverified = entries.segmentParts(group([record('a1', 2, agentSpeaker('agy', null), [text('hi')])], null, segment('s2', 'agy', null)));
  assert.equal(unverified[0].model, null);
  assert.equal(unverified.length, 1, 'no switch line when main gave none');
});

test('an older page goes before what is shown, and a segment cut between pages is one group with the newer page’s switch line', () => {
  const newer = [group([record('b', 5, fable, [text('b')])])], older = [group([record('o', 1, neon, [text('o')])], null, segment('s0', 'agy', 'gemini-4-neon')),
    { segment: segment('s1', 'claude', 'claude-fable-5-2'), entries: [record('a', 2, fable, [text('a')])], switchAfter: null }];
  const merged = entries.prependPage(older, newer);
  assert.deepEqual(merged.map(item => [item.segment.id, item.entries.map(entry => entry.id), !!item.switchAfter]), [['s0', ['o'], false], ['s1', ['a', 'b'], true]]);
  assert.deepEqual(entries.prependPage([], newer), newer);
});

test('the switch line names the lead, the models main verified or only the CLI, and the time', () => {
  const part = (from, to, reason) => entries.segmentParts(group([], seam(from, to, reason))).at(-1);
  const t = i18n.t;
  assert.equal(entries.seamWords(part(fable, neon), '总指挥', t), '总指挥由 Fable 5.2 换为 gemini-4-neon · 23:57');
  assert.equal(entries.seamWords(part(fable, agentSpeaker('codex', null)), '总指挥', t), '总指挥由 Fable 5.2 换为 Codex · 23:57', 'an unverified model is never named');
  assert.equal(entries.seamWords(part(fable, fable, 'new-conversation'), '总指挥', t), '开始了新的对话 · 23:57');
});

test('a pane restarted before its conversation had a message draws one new-conversation line, never two stacked', () => {
  const restarted = (id, withWords) => group(withWords ? [record(`${id}-a`, 2, fable, [text('words')])] : [], seam(fable, fable, 'new-conversation'), segment(id, 'claude', null));
  const lines = groups => entries.roomParts(groups).map(part => part.kind === 'seam' ? part.seam.reason : part.kind);
  assert.deepEqual(lines([restarted('s0', true), restarted('s1', false), restarted('s2', false)]), ['feed', 'new-conversation']);
  assert.deepEqual(lines([restarted('s1', false)]), [], 'an empty conversation at the top draws no line');
  assert.deepEqual(lines([group([record('a', 2, fable, [text('a')])]), restarted('s1', false)]), ['feed', 'lead-switch'], 'a switch line stays');
});

const page = (segments, nextCursor = null, timelineAvailable = true) => ({ ok: true, value: { activeSegment: null, segments, nextCursor, timelineAvailable } });
const fakeTimers = () => { const queue = []; return { queue, set: (run, ms) => { const timer = { run, ms }; queue.push(timer); return timer; }, clear: timer => queue.splice(queue.indexOf(timer), 1) }; };

test('pages load only when asked, older pages go first, and the last page ends the asking', async () => {
  const calls = [], answers = [page([group([record('b', 5, fable, [text('b')])])], 'c1'), page([group([record('a', 1, fable, [text('a')])], seam(neon, fable), segment('s0', 'agy', 'gemini-4-neon'))])];
  const states = [], loader = createRoomLoader(async (cursor, limit) => { calls.push([cursor, limit]); return answers.shift(); }, 20, state => states.push(state), fakeTimers());
  assert.deepEqual(calls, [], 'nothing is asked before the view asks');
  const first = loader.more(); await loader.more();
  await first;
  assert.deepEqual(calls, [[null, 20]], 'one request at a time');
  await loader.more();
  assert.deepEqual(calls, [[null, 20], ['c1', 20]]);
  assert.deepEqual(loader.state.groups.map(item => item.segment.id), ['s0', 's1']);
  assert.equal(loader.state.done, true);
  await loader.more();
  assert.equal(calls.length, 2);
});

test('an unreadable record and a failed request are retried quietly; a stale cursor starts again; nothing is an error', async () => {
  const timers = fakeTimers(), calls = [];
  const answers = [page([], null, false), { ok: false, error: '房间历史已变化，请刷新后重试。' }, page([group([record('a', 1, fable, [text('a')])])], 'c1'),
    { ok: false, error: '房间历史已变化，请刷新后重试。' }, page([group([record('b', 2, fable, [text('b')])])])];
  const loader = createRoomLoader(async cursor => { calls.push(cursor); return answers.shift(); }, 20, () => {}, timers);
  await loader.more();
  assert.equal(loader.state.groups.length, 0);
  assert.equal(loader.state.loading, true, 'still asking, quietly');
  assert.equal(timers.queue[0].ms, RETRY_MS[0]);
  await timers.queue.shift().run();
  await timers.queue.shift().run();
  assert.deepEqual(loader.state.groups.map(item => item.entries[0].id), ['a']);
  assert.equal(loader.state.loading, false);
  await loader.more();
  await timers.queue.shift().run();
  assert.deepEqual(calls, [null, null, null, 'c1', null], 'a cursor main no longer knows starts again from the newest page');
  assert.deepEqual(loader.state.groups.map(item => item.entries[0].id), ['b']);
  assert.equal(Object.keys(loader.state).includes('error'), false);
});

test('a record that stays unreadable shows what came once the retries are spent, and stop cancels a pending retry', async () => {
  const timers = fakeTimers();
  const loader = createRoomLoader(async () => page([group([record('a', 1, fable, [text('a')])])], null, false), 20, () => {}, timers);
  await loader.more();
  assert.deepEqual([loader.state.groups.map(item => item.entries[0].id), loader.state.loading], [['a'], true], 'what could be read is shown while the rest is asked again');
  for (let round = 0; round < RETRY_MS.length; round++) { await timers.queue.shift().run(); }
  assert.deepEqual(loader.state.groups.map(item => item.entries.map(entry => entry.id)), [['a']], 'never twice');
  assert.deepEqual([loader.state.done, loader.state.stalled], [false, true], 'the beginning was not reached');
  const failing = createRoomLoader(async () => ({ ok: false, error: 'x' }), 20, () => {}, timers);
  await failing.more();
  assert.equal(timers.queue.length, 1);
  failing.stop();
  assert.equal(timers.queue.length, 0);
});

// The owner: past 100 records in the current conversation, the earlier ones never showed, and 显示更早的对话 first brought an empty page.
test('the current conversation’s older records join the history after its earlier segments, a page with nothing new is passed by itself, and each record is drawn once', async () => {
  const current = { ...segment('s2', 'claude', 'claude-fable-5-2'), endedAt: null }, owned = (id, minute) => record(id, minute, owner, [text(id)]);
  const newest = Array.from({ length: 100 }, (_, index) => owned(`s2:room:n${index}`, 20 + index));
  const older = [owned('s2:room:o2', 3), owned('s2:room:o1', 2)], earlier = group([record('e', 1, neon, [text('e')])], seam(neon, fable), segment('s1', 'agy', 'gemini-4-neon'));
  const answer = (value, nextCursor) => ({ ok: true, value: { activeSegment: current, segments: [], nextCursor, timelineAvailable: true, ...value } });
  const answers = [answer({ activeEntries: newest }, 'c1'), answer({ activeEntries: [...older].reverse(), segments: [earlier] }, null)], calls = [];
  const live = new Set(newest.map(entry => entry.id.split(':room:')[1]));
  const loader = createRoomLoader(async cursor => { calls.push(cursor); return answers.shift(); }, 20, () => {}, fakeTimers(), () => live);
  await loader.more();
  assert.deepEqual(calls, [null, 'c1'], 'the page the live room already draws whole is passed for the one before it');
  assert.deepEqual(loader.state.groups.map(item => [item.segment.id, item.entries.map(entry => entry.id), !!item.active]),
    [['s1', ['e'], false], ['s2', ['s2:room:o1', 's2:room:o2'], true]], 'after the earlier segment and its switch line, in time order');
  assert.deepEqual([loader.state.done, loader.state.pages], [true, 1]);
  const cut = entries.prependPage([{ segment: current, entries: [owned('s2:room:o0', 1), owned('s2:room:o1', 2)], switchAfter: null, active: true }], loader.state.groups.slice(1));
  assert.deepEqual(cut[0].entries.map(entry => entry.id), ['s2:room:o0', 's2:room:o1', 's2:room:o2'], 'a record on both pages is kept once');
  const pushed = new Map([['o2', { ...older[0], id: 'o2' }], ['n200', owned('n200', 59)]].map(([key, entry]) => [key, { ...entry, segmentId: 's2' }]));
  assert.deepEqual(entries.withLive(loader.state.groups, pushed)[1].entries.map(entry => entry.id), ['s2:room:o1'],
    'what the live room holds is its own to draw, and nothing pushed joins the current conversation above it');
  const empty = createRoomLoader(async () => answer({ activeEntries: newest }, null), 20, () => {}, fakeTimers(), () => live);
  await empty.more();
  assert.deepEqual([empty.state.groups, empty.state.done], [[], true], 'at the beginning the asking ends');
});

// The speakers' heads in order (as tests/speaker-names.test.cjs reads them).
const heads = html => [...html.matchAll(/<span class="reading-node"[^>]*>(.*?)<\/span><div class="reading-step-body"><div class="reading-step-head">(.*?)<\/div>/g)]
  .map(([, node, head]) => ({ mark: /agent-brand-(?!icon)(\w+)/.exec(node)?.[1] ?? /data-icon="(\w+)"/.exec(node)?.[1] ?? null,
    name: /reading-step-label"[^>]*>([^<]*)</.exec(head)?.[1], model: /reading-step-model"[^>]*>([^<]*)</.exec(head)?.[1] ?? null }));
const groups = (props = {}) => renderToStaticMarkup(React.createElement(RoomGroups, { projectId: 'p', onError() {}, ...props }));

test('the history speaks as the live conversation does: the lead by role and model mark, a role by its name, the owner as 你 and an unproven input never as 你', () => {
  team = lead;
  const role = agentSpeaker('codex', 'gpt-6.2-sol', { role: 'role', seatId: 'frontend', seatName: 'frontend' });
  const html = groups({ groups: [group([record('u1', 1, owner, [text('ask')]), record('a1', 2, fable, [text('answer')]), record('x1', 3, unconfirmed, [text('who typed this')]),
    record('f1', 4, role, [text('done')]), record('t1', 5, fable, [{ kind: 'tool-group', entries: [{ kind: 'command', label: 'Bash', status: 'done', detail: '', output: 'tool output' }] }])])] });
  assert.deepEqual(heads(html), [
    { mark: 'User', name: '你', model: null },
    { mark: 'claude', name: '总指挥', model: 'Fable 5.2' },
    { mark: 'Question', name: '来源未核实的消息', model: null },
    { mark: 'codex', name: '前端', model: 'GPT-6.2-Sol' },
  ]);
  assert.match(html, /<p class="room-seam" role="separator">总指挥由 Fable 5\.2 换为 gemini-4-neon · 23:57<\/p>/);
  assert.doesNotMatch(html, /reading-tools|tool output|Bash/, 'no tool step');
  assert.doesNotMatch(html, /result-block|<button/, 'no result card and no action');
});

test('the answer to Agentrix’s notice is a message of its own in the history: its own name line, and the notice is never drawn', () => {
  team = lead;
  const notice = record('n1', 3, { kind: 'system', source: 'notice' }, [text('[Agentrix] Role run r1 has ended.')]);
  const recorded = [record('u1', 1, owner, [text('发布了吗')]), record('a1', 2, fable, [text('还没发布')]), notice, record('a2', 4, fable, [text('通知都处理过了')])];
  const [feed] = entries.segmentParts(group(recorded));
  assert.deepEqual(feed.entries.map(entry => [entry.id, !!entry.internal]), [['u1', false], ['a1', false], ['n1', true], ['a2', false]], 'one feed, the notice in it as main’s own');
  const html = groups({ groups: [group(recorded)] });
  assert.deepEqual(heads(html).map(head => head.name), ['你', '总指挥', '总指挥'], 'two answers, two name lines');
  assert.doesNotMatch(html, /Role run r1/);
});

test('a reply with a picture keeps it, and an owner’s left-out picture says so', () => {
  team = lead;
  const html = groups({ groups: [group([record('u1', 1, owner, [text('draw'), { kind: 'images', items: [], omitted: true }]),
    record('a1', 2, fable, [text('here'), { kind: 'images', items: [{ status: 'ready', src: 'data:image/png;base64,AA', generated: { path: '/p/cat.png', prompt: 'a cat' } }] }])])] });
  assert.match(html, /<img src="data:image\/png;base64,AA" alt="a cat"/);
  assert.match(html, /图片已省略/);
});

test('an owner’s message to members still says whom it went to once it is in the history above the switch line', () => {
  team = lead;
  const sent = { ...record('s1:room:m1', 1, owner, [text('check the button')]), targets: [{ seat: 'frontend' }, { seat: 'tester' }, { runId: 'run-x' }] };
  assert.equal(entries.historyEntry(sent).to, undefined, 'no names without the team');
  assert.deepEqual(entries.historyEntry(sent, targets => targets.map(target => target.seat ?? '?')).to, ['frontend', 'tester', '?']);
  assert.equal(entries.historyEntry({ ...record('a1', 2, fable, [text('x')]), targets: [{ seat: 'frontend' }] }, () => ['前端']).to, undefined, 'only the owner’s message goes to members');
  const html = groups({ groups: [group([sent, record('a1', 2, fable, [text('ok')])])] });
  const marks = ['前端', 'tester', '角色'].map(name => `<span class="reading-room-mark">@${name}</span>`).join(' ');
  assert.match(html, new RegExp(`<span class="reading-room-to">${marks}</span> check the button`),
    'a seat by its role name, a run with no seat as a role, as "@" marks before the words');
  assert.equal(groups({ groups: [group([record('u1', 1, owner, [text('to the lead')])])] }).includes('reading-room-to'), false, 'a message to the lead names no one');
  // One send to the lead and a role, reopened: the lead's own record is the one message, and the room's record of the send is not drawn again.
  const both = { ...record('s1:room:m2', 3, owner, [text('目前还有遗留问题吗')]), targets: [{ seat: 'tester' }], withLead: true };
  assert.equal(entries.historyEntry(both, () => ['测试']), null);
  const reopened = groups({ groups: [group([record('u2', 3, owner, [text('@总指挥 @tester 目前还有遗留问题吗')]), both, record('a2', 4, fable, [text('ok')])])] });
  assert.equal(reopened.match(/目前还有遗留问题吗/g).length, 1, 'one message of the owner’s');
});

test('an owner’s message to members, reopened in the history, still says each member’s receipt with main’s reason', () => {
  team = lead;
  const sent = { ...record('s1:room:m3', 1, owner, [text('看下这张图'), { kind: 'images', items: [{ status: 'ready', src: 'data:image/jpeg;base64,AA' }], count: 1 }]),
    targets: [{ seat: 'frontend' }, { seat: 'tester' }],
    deliveries: [{ target: { seat: 'frontend' }, runId: 'r1', status: 'delivered' },
      { target: { seat: 'tester' }, runId: null, status: 'failed', reason: '这个角色收不了图片：原图合计超过 1.5 MB。' }] };
  const names = targets => targets.map(target => target.seat === 'frontend' ? '前端' : '测试');
  assert.deepEqual(entries.historyEntry(sent, names).deliveries, [{ name: '前端', status: 'delivered' },
    { name: '测试', status: 'failed', reason: '这个角色收不了图片：原图合计超过 1.5 MB。' }]);
  assert.equal(entries.historyEntry({ ...sent, speaker: fable }, names).deliveries, undefined, 'only the owner’s message carries receipts');
  const html = groups({ groups: [group([sent, record('a1', 2, fable, [text('ok')])])] });
  assert.match(html, /<small role="status">前端 已送达<\/small>/, 'a member it reached, by name');
  assert.match(html, /<div class="reading-undelivered" role="alert"><small>tester 未送达：这个角色收不了图片：原图合计超过 1\.5 MB。<\/small><\/div>/,
    'a member it never reached in the warning line, with main’s reason as main gave it');
  assert.equal(groups({ groups: [group([record('u1', 1, owner, [text('to the lead')])])] }).includes('reading-undelivered'), false, 'no receipt, no line');
});

// A message to an offline role, sent before a restart and delivered after it while the lead opened a new conversation: the old conversation holds both
// of the owner's messages, the role's words, its first report and its answer to the second message; the new one holds only the second report.
const fromRole = runId => agentSpeaker('claude', 'claude-sonnet-5-5', { role: 'role', seatId: 'frontend', seatName: 'frontend', runId });
const inOld = (entry, patch = {}) => ({ ...entry, segmentId: 'old', ...patch });
const toRole = (id, minute, words, status, reason) => inOld(record(id, minute, owner, [text(words)]), { targets: [{ seat: 'frontend' }],
  deliveries: [{ target: { seat: 'frontend' }, runId: 'r1', status, ...(reason ? { reason } : {}) }] });
const report = (id, minute, runId, summary) => record(id, minute, fromRole(runId),
  [{ kind: 'handback', runId, summary, changedFiles: 0, checks: { passed: 1, failed: 0 }, needsDecision: 0 }]);
const restarted = () => {
  const page = [group([toRole('old:room:m1', 1, 'SECOND 断线后的留言', 'started'), inOld(record('old:room:reply:m1:r1', 2, fromRole('r1'), [text('第一条的回答')])),
    inOld(report('old:room:handback:r1', 2, 'r1', '第一份报告')), toRole('old:room:m2', 3, 'SECOND 重启前的留言', 'waiting', '远程电脑连不上')],
  seam(fable, fable, 'new-conversation'), segment('old', 'claude', 'claude-fable-5-2'))];
  // What main pushed since the page was read: the second message's receipt (by its message id), the role's answer to it, and the new conversation's report.
  const resumed = { ...page[0].entries[3], id: 'm2', deliveries: [{ target: { seat: 'frontend' }, runId: 'r2', status: 'resumed' }] };
  const answer = inOld(record('old:room:reply:m2:r2', 4, fromRole('r2'), [text('第二条的回答')]), { replyTo: { entryId: 'm2', excerpt: 'SECOND 重启前的留言' } });
  const later = { ...report('new:room:handback:r2', 4, 'r2', '第二份报告'), segmentId: 'new' };
  return { page, pushed: new Map([resumed, answer, later].map(entry => [entry.id, entry])) };
};

test('a message delivered after its conversation ended says main’s newest receipt above the switch line, and what came for it since joins it', () => {
  team = lead;
  const { page, pushed } = restarted(), merged = entries.withLive(page, pushed);
  assert.deepEqual(merged[0].entries.map(entry => entry.id), ['old:room:m1', 'old:room:reply:m1:r1', 'old:room:handback:r1', 'm2', 'old:room:reply:m2:r2'],
    'the receipt replaces the record it names, the answer joins its conversation by time, the new conversation’s report stays out');
  assert.equal(entries.withLive(page, new Map()), page, 'nothing pushed: the same pages');
  assert.equal(entries.withLive(page, new Map([...pushed].slice(2))), page, 'an entry of another conversation changes no page');
  assert.deepEqual(entries.historyIds(merged), ['old:room:m1', 'old:room:reply:m1:r1', 'm2', 'old:room:reply:m2:r2', 'old:room:handback:r1'],
    'the live items leave what the history now draws to it');
  const html = groups({ groups: merged });
  assert.match(html, /<small role="status">已接着上次的会话<\/small>/);
  assert.doesNotMatch(html, /等前端上线|远程电脑连不上/, 'no stale wait');
  const late = { ...merged[0].entries[0], deliveries: [{ target: { seat: 'frontend' }, runId: null, status: 'waiting' }] };
  assert.equal(entries.withLive(page, new Map([[late.id, late]]))[0].entries[0].deliveries[0].status, 'started', 'nor one an older push brings back late');
});

test('a conversation’s own report and answers stay in it above the switch line, in main’s order; the new conversation’s report is not drawn there', () => {
  team = lead;
  const { page, pushed } = restarted(), merged = entries.withLive(page, pushed);
  assert.deepEqual(entries.roomParts(merged).map(part => part.kind === 'feed' ? part.entries.map(entry => entry.id) : part.key), [
    ['old:room:m1', 'old:room:reply:m1:r1'], 'old:run:r1', ['m2', 'old:room:reply:m2:r2'], 'switch:claude-fable-5-2']);
  const html = groups({ groups: merged }), said = ['SECOND 断线后的留言', '第一条的回答', '第一份报告', 'SECOND 重启前的留言', '第二条的回答', '开始了新的对话']
    .map(words => html.indexOf(words));
  assert.ok(said.every((at, index) => at >= 0 && (!index || at > said[index - 1])), `drawn in main’s order: ${said}`);
  assert.doesNotMatch(html, /第二份报告/);
  // A run of the old conversation still at work stays with the live items (its line at work and clock), and the history draws it once it ends.
  const working = inOld(record('old:room:dispatch:r3', 5, fable, [{ kind: 'dispatch', runId: 'r3', seat: 'frontend', title: '再看看', state: 'running',
    readOnly: false, startedAt: at(5), endedAt: null }]));
  const going = [{ ...merged[0], entries: [...merged[0].entries, working] }];
  assert.equal(entries.historyIds(going).includes(working.id), false);
  assert.equal(entries.roomParts(going).some(part => part.key === 'old:run:r3'), false);
  const ended = entries.withLive(going, new Map([[working.id, { ...working, blocks: [{ ...working.blocks[0], state: 'done', endedAt: at(6) }] }]]));
  assert.ok(entries.historyIds(ended).includes(working.id));
  assert.equal(entries.roomParts(ended).at(-2).key, 'old:run:r3', 'the ended run in its place, before the switch line');
});

test('the room asks for a page only when the view lets it: not while the conversation below has earlier pages, nor while one is on its way', () => {
  const asked = [], told = [], harness = hookHarness('src/features/room/RoomHistory.tsx', {
    '@phosphor-icons/react': icons, './useRoomHistory': { useRoomHistory: () => room, ROOM_PAGE: 20 }, './room.css': {},
    './ConversationFeed': { ConversationDecorations: React.createContext(null), ConversationFeed: () => null },
    './feed-parts': { TimelineStep: () => null, UserImages: () => null }, './room-entries': entries,
    './useSeatNames.ts': { useTeam: () => team }, './i18n': i18n, './role-steps.ts': load('src/shared/role-steps.ts'),
    './room-shown': { showInHistory: (...args) => told.push(args) }, './RoomLive': { RoomLiveItem: () => null }, './useRoomLive': { usePaneEntries: () => live },
  });
  const show = (state, props = {}) => { room = { groups: [], loading: false, done: false, pages: 0, more: () => asked.push(state), ...state };
    harness.render('RoomHistory', { projectId: 'p', terminalId: 't', session: 's', scroller: { current: null }, onError() {}, ...props }); };
  try {
    show({ pages: 0 }, { held: true });
    assert.deepEqual(asked, []);
    show({ pages: 0, loading: true });
    assert.deepEqual(asked, []);
    show({ pages: 0 });
    assert.equal(asked.length, 1);
    show({ pages: 1, done: true, groups: [group([record('u1', 1, owner, [text('ask')]), record('d1', 2, fable, [{ kind: 'dispatch', runId: 'r', seat: 'frontend', title: 'x',
      state: 'done', readOnly: false, startedAt: 1, endedAt: 2 }]), record('d2', 3, fable, [{ kind: 'dispatch', runId: 'w', seat: 'frontend', title: 'y',
      state: 'running', readOnly: false, startedAt: 3, endedAt: null }])])] });
    assert.equal(asked.length, 1);
    assert.deepEqual(told.at(-1), ['p', 't', ['u1', 'd1']], 'the history tells the live items what it draws, and only that: a run still at work stays theirs');
    const { page, pushed } = restarted();
    live = pushed;
    show({ pages: 1, done: true, groups: page });
    assert.deepEqual(told.at(-1)[2], entries.historyIds(entries.withLive(page, pushed)), 'what main pushed since for its conversations is the history’s');
  } finally { harness.dispose(); room = null; live = new Map(); }
});

// A resumed session's view stays at its end (or is empty, its top always in view) while it restores: the room asks its first page once, never one
// page after another; further pages come from the button or once the owner scrolls up.
test('at the end of the view the room asks its first page once and then waits for the button; scrolled up it asks page after page', () => {
  const asked = [], elements = node => Array.isArray(node) ? node.flatMap(elements) : React.isValidElement(node) ? [node, ...elements(node.props.children)] : [];
  const harness = hookHarness('src/features/room/RoomHistory.tsx', {
    '@phosphor-icons/react': icons, './useRoomHistory': { useRoomHistory: () => room, ROOM_PAGE: 20 }, './room.css': {},
    './ConversationFeed': { ConversationDecorations: React.createContext(null), ConversationFeed: () => null },
    './feed-parts': { TimelineStep: () => null, UserImages: () => null }, './room-entries': entries,
    './useSeatNames.ts': { useTeam: () => team }, './i18n': i18n, './role-steps.ts': load('src/shared/role-steps.ts'), './room-shown': { showInHistory() {} },
    './RoomLive': { RoomLiveItem: () => null }, './useRoomLive': { usePaneEntries: () => live },
  });
  const show = (state, props = {}) => { room = { groups: [], loading: false, done: false, pages: 0, more: () => asked.push(state.pages), ...state };
    return elements(harness.render('RoomHistory', { projectId: 'p', terminalId: 't', session: 's', scroller: { current: null }, onError() {}, ...props }).result)
      .find(element => element.type === 'button'); };
  try {
    assert.equal(show({ pages: 0 }, { held: true }), undefined, 'a view still restoring holds the room: no request and no button');
    assert.deepEqual(asked, []);
    show({ pages: 0 });
    assert.deepEqual(asked, [0], 'at the end, the first page once');
    const button = show({ pages: 1 });
    assert.deepEqual(asked, [0], 'no second page by itself while the view stays at its end');
    assert.ok(button, 'the button asks for more');
    button.props.onClick(); assert.deepEqual(asked, [0, 1]);
    show({ pages: 1 }, { autoLoad: true });
    assert.deepEqual(asked, [0, 1, 1], 'scrolled up, the top coming near asks the next page');
    assert.equal(show({ pages: 2, done: true }), undefined, 'the last page ends the button');
  } finally { harness.dispose(); room = null; }
});

// A resumed session shows only its newest messages while main keeps its earlier pages (start 0, hasEarlier): the room's items older than the first one
// shown wait with those pages, so a hundred of them never land on the first screen; a run in progress and what is newer stay.
test('with earlier pages to come, the room’s items older than the shown part wait, and a conversation without times takes only the newest few', () => {
  const { ConversationDecorations, ConversationFeed } = load('src/features/reading/ConversationFeed.tsx');
  const marker = (key, time, keep) => ({ key, at: time, keep, node: React.createElement('p', { className: 'inserted' }, key) });
  const drawn = (entriesOf, inserts, hasEarlier) => renderToStaticMarkup(React.createElement(ConversationDecorations.Provider,
    { value: { start: 0, hasEarlier, status: null, running: false, beforeResult: null, afterResult: null } },
    React.createElement(ConversationFeed, { entries: entriesOf, agent: 'claude', projectId: 'p', live: false, onError() {}, inserts })));
  const shown = [{ id: 'u1', at: at(50), role: 'user', text: 'newest ask', sender: { kind: 'owner' } }, { id: 'a1', at: at(51), role: 'assistant', text: 'on it' }];
  const old = Array.from({ length: 100 }, (_, index) => marker(`old-${index}`, at(0) + index * 1000));
  const inserts = [...old, marker('running', at(1), true), marker('newer', at(52))], count = html => (html.match(/class="inserted"/g) ?? []).length;
  const paged = drawn(shown, inserts, true);
  assert.equal(count(paged), 2, 'none of the hundred older items');
  assert.match(paged, />running</); assert.match(paged, />newer</);
  assert.equal(count(drawn(shown, inserts, false)), 102, 'with nothing earlier to come, every item is placed by time');
  const untimed = shown.map(({ at: _, ...entry }) => entry);
  const few = drawn(untimed, inserts, true);
  assert.equal(count(few), 13, 'without times in the shown part, the newest twelve and the run in progress');
  assert.match(few, />newer</); assert.match(few, />old-99</); assert.doesNotMatch(few, />old-88</);
});

test('a page landing above moves the scroll by its height, also when the view’s scroll was not known yet as the history mounted', () => {
  const { keepPlace } = load('src/features/room/RoomHistory.tsx'), observers = [], previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class { constructor(run) { this.run = run; observers.push(this); } observe() {} disconnect() { this.gone = true; } };
  try {
    const node = { offsetHeight: 0 }, scroller = { current: null }, area = { scrollTop: 120 };
    const stop = keepPlace(node, scroller);
    observers[0].run();
    scroller.current = area;
    node.offsetHeight = 485; observers[0].run();
    assert.equal(area.scrollTop, 605, 'the first page');
    node.offsetHeight = 714; observers[0].run();
    assert.equal(area.scrollTop, 834, 'the second page');
    observers[0].run();
    assert.equal(area.scrollTop, 834, 'no change, no move');
    stop();
    assert.equal(observers[0].gone, true);
  } finally { globalThis.ResizeObserver = previous; }
});

test('the room writes to no terminal, expands nothing, raises no notice and keeps nothing in the browser', () => {
  const forbidden = /writeTerminal|pasteTerminal|terminalFocus|onExpand|expandProject|notify|Notification|completion|localStorage|sessionStorage|console\./;
  for (const name of fs.readdirSync(path.join(root, 'src/features/room')).filter(name => /\.tsx?$/.test(name))) {
    assert.doesNotMatch(source(`src/features/room/${name}`), forbidden, name);
  }
});

test('every row that names its speaker shares one routing listener, and a routing change still reaches each of them', async t => {
  const told = [], cleanups = [];
  let check = null;
  // Resolves once every row has been told a team: each row's state update is the event.
  const allTold = () => new Promise(resolve => { check = () => { if (told.every(team => team?.conductor === true)) resolve(); }; check(); });
  const react = {
    useState: initial => {
      const index = told.length; told.push(typeof initial === 'function' ? initial() : initial);
      return [told[index], value => { told[index] = value; check?.(); }];
    },
    useEffect: run => { cleanups.push(run()); },
  };
  const { useTeam } = rendererLoader({ react })('src/shared/useSeatNames.ts');
  const listeners = new Set(), previous = globalThis.window;
  let reads = 0;
  globalThis.window = { agentrix: {
    routingSeats: async projectId => { reads++; return { conductor: true, lead: 'lead', effective: {}, roles: [{ id: 'lead', name: `${projectId} lead` }] }; },
    onRouting: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  } };
  t.after(() => { globalThis.window = previous; });
  for (let row = 0; row < 40; row++) useTeam(row % 2 ? 'a' : 'b');
  assert.equal(listeners.size, 1, 'one listener for every row of every project');
  await allTold();
  told.fill(null); reads = 0;
  const changed = allTold();
  for (const listener of listeners) listener();
  await changed;
  assert.equal(reads, 2, 'a change is read once per project and reaches every row');
  for (const cleanup of cleanups) cleanup();
  assert.equal(listeners.size, 0, 'the last row to go ends the listener');
});
