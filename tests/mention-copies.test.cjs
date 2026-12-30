const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const types = require('../src/shared/room-types.ts'), { knowRuns } = types;
const { leadShown } = require('../src/features/reading/member-names.ts');
const mentions = require('../src/features/reading/room-mentions.ts'), tokens = require('../src/features/reading/mention-tokens.ts');

// Several copies of a seat at work (开发, 开发 #2): the "@" list, the message and its receipt each name one of them. Main's room is the real one, over stand-in runs.
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const roles = [{ id: 'lead', name: '总指挥', agent: 'claude', model: 'claude-opus-5-5' }, { id: 'developer', name: '开发', agent: 'claude', model: 'claude-opus-5-5' }];
const run = (id, seat, startedAt, extra = {}) => ({ id, seat, title: `任务 ${id}`, agent: 'claude', state: 'running', startedAt, session: `s-${id}`, ...extra });
const both = () => [run('one', 'developer', 1), run('two', 'developer#2', 2)];
function room(runs, { ssh = false, ...overrides } = {}) {
  const inbox = [], launched = [], stored = [];
  const scope = { project: { id: 'p', ...(ssh && { kind: 'ssh' }) }, terminalId: 't', segmentId: 's', roles, leadSeat: 'lead', runs, conductor: true, session: {} };
  const main = createRoomSend({ scope: async () => ({ ...scope }), record: async (_room, entry) => { stored.push(entry); return true; },
    intervene: async (_terminal, call, _text, _id) => { inbox.push(call.slice('dispatch:'.length)); return { status: 'delivered' }; },
    launch: async (_room, _role, options) => { launched.push(options.previous?.id ?? null); return { runId: 'new' }; },
    latest: async (_room, id) => stored.findLast(entry => entry.id === id), ...overrides });
  const send = (targets, more = {}) => main.send('p', 't', { text: 'hi', targets, ...more });
  return { main, send, inbox, launched, stored };
}

test('while several copies work main lists each by its own name, seat and state, the plain one first; one alone is listed as before', async () => {
  const listed = async runs => (await room(runs).main.members('p', 't'))[1].running;
  assert.deepEqual(await listed([run('one', 'developer', 1), run('two', 'developer#2', 2, { state: 'waiting' }), run('old', 'developer#3', 3, { state: 'done' })]),
    [{ runId: 'one', title: '任务 one', seat: 'developer', name: '开发' }, { runId: 'two', title: '任务 two', seat: 'developer#2', name: '开发 #2', awaiting: true }]);
  assert.deepEqual(await listed([run('two', 'developer#2', 2)]), [{ runId: 'two', title: '任务 two' }]);
});

test('a plain @开发 goes to the copy of that name, else to the newest, and the receipt names who got it only where several were possible; the same over SSH', async () => {
  for (const ssh of [false, true]) {
    for (const [runs, id, receiver] of [[both(), 'one', '开发'], [[run('two', 'developer#2', 2), run('three', 'developer#3', 3)], 'three', '开发 #3'], [[run('two', 'developer#2', 2)], 'two']]) {
      const { send, inbox } = room(runs, { ssh }), target = { seat: 'developer' };
      assert.deepEqual((await send([target])).deliveries, [{ target, runId: id, status: 'delivered', ...(receiver && { receiver }) }]);
      assert.deepEqual(inbox, [id]);
    }
  }
  const { send, inbox } = room(both());
  assert.deepEqual((await send([{ runId: 'two' }])).deliveries, [{ target: { runId: 'two' }, runId: 'two', status: 'delivered', receiver: '开发 #2' }]);
  assert.deepEqual(inbox, ['two'], 'the chosen one alone');
});

test('a chosen copy that ended goes on in its own conversation, a run that goes on with it already gets the message, and no other run does', async () => {
  const two = () => run('two', 'developer#2', 2, { state: 'done' }), later = run('other', 'developer#2', 3), target = { runId: 'two' };
  const resumed = room([run('one', 'developer', 1), two(), later]);
  assert.equal((await resumed.send([target])).deliveries[0].status, 'resumed');
  assert.deepEqual([resumed.launched, resumed.inbox], [['two'], []]);
  // The run at work as the start finds it, or as the roster has it. One still starting has no session but the one it was started with.
  for (const [work, goesOn] of [[{ id: 'one' }, false], [{ id: 'more', session: 's-more' }, false], [{ id: 'more', session: 's-two' }, true]]) for (const state of ['starting', 'running']) {
    const busy = room([two()], { launch: async () => ({ busyRun: { seat: 'developer', state, ...work } }) }), [got] = (await busy.send([target])).deliveries;
    assert.deepEqual([got.status, busy.inbox], goesOn ? ['delivered', ['more']] : ['failed', []]);
    if (!goesOn) assert.match(got.reason, /另一项任务/);
  }
  const listed = room([two(), later, run('more', 'developer', 4, { session: 's-two' })]);
  assert.deepEqual([(await listed.send([target])).deliveries[0].runId, listed.inbox, listed.launched], ['more', ['more'], []]);
  // Started here a moment ago, so its session is not known yet.
  const runs = [two()], again = room(runs); await again.send([target]);
  runs.push(run('new', 'developer', 5, { state: 'starting', session: null }));
  assert.deepEqual([(await again.send([target])).deliveries[0].runId, again.inbox, again.launched], ['new', ['new'], ['two']]);
});

test('a copy is no number to main, and a run nobody knows gets nothing: both are refused, and no other copy has the message', async () => {
  const { main, send, inbox, launched } = room(both()), [gone] = (await send([{ runId: 'gone' }])).deliveries;
  assert.equal(gone.status, 'failed'); assert.match(gone.reason, /找不到接收这条消息的任务/);
  await assert.rejects(send([{ seat: 'developer#2' }]), /至少选择/);
  await assert.rejects(main.withdraw('p', 't', randomUUID(), { seat: 'developer#2' }), /无效的撤回请求/);
  assert.deepEqual([inbox, launched], [[], []]);
});

test('a message sent again to the copy that refused it reaches it, though the other copy has the message', async () => {
  let refuse = true;
  const inbox = [], main = room(both(), { intervene: async (_terminal, call) => {
    const id = call.slice('dispatch:'.length); inbox.push(id);
    return id === 'two' && refuse ? { status: 'rejected' } : { status: 'delivered' }; } });
  const messageId = randomUUID(), targets = [{ runId: 'one' }, { runId: 'two' }];
  const first = await main.send(targets, { messageId });
  assert.deepEqual(first.deliveries.map(({ status }) => status), ['delivered', 'failed']);
  main.stored[0].deliveries = first.deliveries; refuse = false;
  const again = await main.send([{ runId: 'two' }], { resendOf: messageId });
  assert.notEqual(again.messageId, messageId);
  assert.deepEqual(inbox, ['one', 'two', 'two']);
  const nobody = await main.send([{ runId: 'one' }], { resendOf: messageId });
  assert.deepEqual([nobody.messageId, inbox.length], [messageId, 3], 'who has it gets it no second time');
});

test('a plain mark that got the message says nothing of the copy chosen beside it: that one is sent it again', async () => {
  const main = room(both(), { intervene: async (_terminal, call) => ({ status: call === 'dispatch:two' ? 'rejected' : 'delivered' }) }), messageId = randomUUID();
  const { deliveries } = await main.send([{ seat: 'developer' }, { runId: 'two' }], { messageId });
  const again = room(both(), { latest: async () => ({ ...main.stored[0], deliveries }) });
  await again.send([{ runId: 'two' }], { resendOf: messageId });
  assert.deepEqual([deliveries.map(({ status }) => status), again.inbox], [['delivered', 'failed'], ['two']]);
});

// The role is offline as the message is sent, and online again after a restart: `later` is at work by then.
async function overRestart(t, targets, later, between = async () => {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-copies-')), launched = [], inbox = [], said = [];
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const now = { runs: [run('one', 'developer', 1, { state: 'done' }), run('two', 'developer#2', 2, { state: 'done' })],
    roles: roles.map(role => ({ ...role, presence: { state: 'offline', reason: 'ssh' } })) };
  const open = () => room([], { pendingDirectory: directory, scheduleTimer: () => ({ unref() {} }),
    scope: async () => ({ project: { id: 'p' }, terminalId: 't', segmentId: 's', leadSeat: 'lead', conductor: true, session: {}, ...now }),
    completeTargets: async (_room, _entry, deliveries) => { said.push(deliveries.map(({ status }) => status)); },
    intervene: async (_terminal, call) => { inbox.push(call.slice('dispatch:'.length)); return { status: 'delivered' }; },
    launch: async (_room, _role, options) => { launched.push(options.previous.id); return { runId: `new-${launched.length}` }; } }).main;
  const before = open(), { messageId } = await before.send('p', 't', { text: 'hi', targets }); before.dispose();
  const after = open(); t.after(() => after.dispose());
  await between(after, messageId);
  now.runs.push(...later); now.roles = roles; await after.refreshRoom('p', 't');
  return { launched, inbox, said: said.at(-1) };
}
test('a message that waits for a copy goes to that task after a restart, whoever has its number by then, or is taken back by its run', async t => {
  const other = [run('fresh', 'developer', 3), run('other', 'developer#2', 4)], chosen = [{ runId: 'one' }, { runId: 'two' }];
  assert.deepEqual(await overRestart(t, chosen, other), { launched: ['one', 'two'], inbox: [], said: ['resumed', 'resumed'] });
  // A plain mark that came to the same run by then stays with it: neither is told delivered to somebody else.
  assert.deepEqual(await overRestart(t, [{ seat: 'developer' }, { runId: 'two' }], other), { launched: ['two'], inbox: [], said: ['resumed', 'resumed'] });
  assert.deepEqual(await overRestart(t, chosen, other, (main, id) => main.withdraw('p', 't', id, { runId: 'two' })), { launched: ['one'], inbox: [], said: ['resumed', 'withdrawn'] });
});

// ---- the window ----
const TEAM = async runs => (await room(runs).main.members('p', 't'));
function box(t, answers) {
  const sent = [], node = { selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {} }, state = { draft: '', targets: [], errors: [] };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { room: {
    members: async () => ({ ok: true, value: await answers.team() }), withdraw: async (...args) => { sent.push(args.at(-1)); return { ok: true }; },
    send: async (_project, _terminal, input) => { sent.push(input.targets); return { ok: true, value: { messageId: input.messageId, deliveries: answers.receipts(input) } }; } } } }) });
  const harness = hookHarness('src/features/reading/useMentions.ts', { './i18n': { t: fill }, './mention-tokens': tokens }); t.after(() => harness.dispose());
  const render = () => harness.render('useMentions', { projectId: 'p', terminalId: 't', draft: state.draft, input: { current: node }, disabled: false, edit: value => { state.draft = value; },
    onError: message => state.errors.push(message), targets: state.targets, onTargets: list => { state.targets = list; },
    holdTargets: () => ({ draft: 'box', mark: change => { state.targets = [...change(state.targets)]; }, held: () => true }) }).result;
  const flush = async () => { for (let turn = 0; turn < 40; turn++) await null; };
  return { sent, state, flush, render, async type(value) { state.draft = value; node.selectionStart = node.selectionEnd = value.length; render(); await flush(); return render(); } };
}
const rows = list => list.items.map(({ member }) => [member.seat, member.name, member.copy?.title]);
const view = t => { const harness = hookHarness('src/features/reading/PendingPromptEntries.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill },
  './Timeline': { TimelineStep: ({ children }) => React.createElement('section', null, children) }, './Markdown': { Markdown: () => null }, './UserAvatar': { UserAvatar: () => null },
  './file-popup': { showPopup() {} }, './pasted-pictures': { withPictures: (text, images) => ({ text, images: images ?? [] }) }, './message-quote': require('../src/features/reading/message-quote.ts'), './time': { dayClock: String } });
  t.after(() => harness.dispose()); return harness.load('src/features/reading/PendingPromptEntries.tsx'); };
const words = (Component, props) => renderToStaticMarkup(React.createElement(Component, props)).replace(/<[^>]+>/g, '');

test('the @ list has a row for each copy at work with its task under the name; the one picked is marked, sent to by its run, taken back by it and named', async t => {
  let team = await TEAM(both());
  const window = box(t, { team: () => team, receipts: ({ targets }) => targets.map(target => ({ target, runId: 'two', status: 'waiting' })) });
  const list = await window.type('@开发');
  assert.deepEqual(rows(list), [['developer', '开发', '任务 one'], ['developer#2', '开发 #2', '任务 two']]);
  const palette = hookHarness('src/features/reading/MentionPalette.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill }, './Timeline': { AgentMark: () => null }, './mention-tokens': tokens });
  t.after(() => palette.dispose());
  assert.match(renderToStaticMarkup(React.createElement(palette.load('src/features/reading/MentionPalette.tsx').MentionPalette, { mentions: list })),
    /is-copy"[^]*<span>开发 #2<span class="reading-member-task" title="任务 two">任务 two<\/span><\/span>/);
  assert.deepEqual(rows(await window.type('@开发#2')).map(([seat]) => seat), ['developer#2'], 'the number is typed without the space');
  // It ends before main bears the mark out: the mark stays that copy's, as an ended member's does.
  team = await TEAM([run('one', 'developer', 1)]);
  window.render().complete(list.items[1]); await window.flush();
  assert.deepEqual([window.state.targets.map(({ seat, copy }) => [seat, copy.runId]), window.state.errors], [[['developer#2', 'two']], []]);
  const messageId = randomUUID(), { deliveries } = await mentions.sendToRoom({ projectId: 'p', terminalId: 't', messageId, text: 'hi', targets: window.state.targets });
  assert.deepEqual([window.sent, deliveries.map(({ seat, name }) => [seat, name])], [[[{ runId: 'two' }]], [['developer#2', '开发 #2']]]);
  assert.match(words(view(t).RoomSentEntries, { messages: mentions.roomSent('t') }), /@开发 #2 hi/);
  await mentions.withdrawFromRoom({ projectId: 'p', terminalId: 't', messageId, seat: 'developer#2' });
  assert.deepEqual(window.sent.at(-1), { runId: 'two' });
});

test('both copies marked are two receivers with a receipt each; one working copy is listed, sent to and told as before', async t => {
  // The window may have heard of the second run by its member's seat alone before.
  knowRuns([['run-b', 'developer']]);
  let team = await TEAM([run('run-a', 'developer', 1), run('run-b', 'developer#2', 2)]);
  const window = box(t, { team: () => team, receipts: ({ targets }) => targets.map(target => ({ target, runId: target.runId ?? 'run-b', status: target.runId === 'run-b' ? 'failed' : 'delivered' })) });
  const list = await window.type('@开'), targets = list.items.map(item => mentions.mentionTarget(item));
  const { deliveries } = await mentions.sendToRoom({ projectId: 'p', terminalId: 't', text: 'hi', targets });
  assert.deepEqual(deliveries.map(({ seat, status }) => [seat, status]), [['developer', 'delivered'], ['developer#2', 'failed']]);
  team = await TEAM([run('run-b', 'developer#2', 2)]);
  await window.type('@'); await window.flush();
  assert.deepEqual(rows(await window.type('@开')), [['developer', '开发', undefined]]);
  await mentions.sendToRoom({ projectId: 'p', terminalId: 't', text: 'hi', targets: [team[1]] });
  assert.deepEqual(window.sent.at(-1), [{ seat: 'developer' }]);
});

test('the receipt says who got it: 已送达 开发 #2, in the owner’s language, beside others by name; a receipt of one possible receiver says 已送达 alone', t => {
  const { DeliveryNotes } = view(t), note = (status, receiver, seat = 'developer') => mentions.deliveryNote({ status, receiver }, seat, () => '开发');
  const said = (...deliveries) => words(DeliveryNotes, { deliveries });
  assert.deepEqual([said(note('delivered', '开发 #2')), said(note('queued', '开发')), said(note('unknown', '开发 #2')), said(note('delivered'))],
    ['已送达 开发 #2', '已排队 开发', '开发 #2 送达状态未知', '已送达']);
  assert.equal(said(note('delivered', '开发 #2'), { name: '审查', status: 'delivered' }), '开发 #2 已送达；审查 已送达');
  const english = key => ({ 开发: 'Developer' })[key] ?? key;
  assert.deepEqual([mentions.memberLabel({ seat: 'developer#2', name: '开发 #2' }, english), mentions.memberLabel({ seat: 'x-dev-1#2', name: '开发 #2' }, english)], ['Developer #2', '开发 #2']);
});

test('the lead’s message reads the mark of a numbered copy back whole where it went to that copy; any other "#2" is the owner’s own words', () => {
  const read = (words, ...copies) => { const { names, rest } = mentions.leadingMark(words, '总指挥', ['总指挥', '开发'], copies); return [names, rest]; };
  assert.deepEqual(read('@总指挥 @开发 @开发 #2 看下', '开发 #2'), [['总指挥', '开发', '开发 #2'], '看下']);
  assert.deepEqual(read('@总指挥 @开发 #2 号问题看下'), [['总指挥', '开发'], '#2 号问题看下']);
  assert.deepEqual(read('@总指挥 @开发 #2 号问题看下', '开发'), [['总指挥', '开发'], '#2 号问题看下'], 'the first copy was chosen');
  assert.deepEqual(read('@总指挥 @开发 #21 是什么', '开发 #2'), [['总指挥', '开发'], '#21 是什么']);
  assert.deepEqual(mentions.leadingMark('@总指挥 @开发 #2 看下', 'Lead', [{ sent: '总指挥', shown: 'Lead' }, { sent: '开发', shown: 'Developer' }], ['Developer #2']), { names: ['Lead', 'Developer #2'], rest: '看下' });
});

test('a copy’s number that is known only after the message went out is on its bubble, its receipt and the lead’s words, each copy with its own receipt', async t => {
  for (const [at, withLead] of [['before the answer', false], ['after it', false], ['after it', true]]) {
    const answer = Promise.withResolvers(), id = `${at}-${withLead}`, [one, two] = [`${id}-1`, `${id}-2`], terminalId = `t-${id}`;
    stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { room: { send: () => answer.promise } } }) });
    const targets = [one, two].map(runId => types.copyTarget([{ ...types.unlisted('lead'), name: '总指挥' }, { ...types.unlisted('developer'), name: '开发' }], { runId, of: 'developer' })), messageId = randomUUID(), tell = () => knowRuns([[two, 'developer#2']]);
    const sending = mentions.sendToRoom({ projectId: 'p', terminalId, messageId, text: '#2 号问题', targets, withLead, lead: withLead ? 'l1' : undefined });
    if (at === 'before the answer') tell();
    answer.resolve({ ok: true, value: { messageId, deliveries: [one, two].map((runId, index) => ({ target: { runId }, runId, status: index ? 'waiting' : 'delivered' })) } });
    const { deliveries } = await sending; if (at === 'after it') tell();
    const [bubble] = mentions.roomSent(terminalId);
    assert.deepEqual([bubble.to, bubble.seats, bubble.deliveries.map(({ name, seat, status }) => [name, seat, status])],
      [['开发', '开发 #2'], ['developer', 'developer#2'], [['开发', 'developer', 'delivered'], ['开发 #2', 'developer#2', 'waiting']]], id);
    assert.equal(deliveries.length, 2);
    if (!withLead) { assert.match(words(view(t).RoomSentEntries, { messages: [bubble] }), /@开发 @开发 #2 #2 号问题/); continue; }
    const shown = leadShown('> 引用\n\n@总指挥 @开发 @开发 #2 号问题', bubble, fill);
    assert.deepEqual(shown, { to: ['开发', '开发 #2'], text: '> 引用\n\n@总指挥 @开发 @开发 #2 #2 号问题' });
    const said = Object.assign([...bubble.deliveries], { withLead: { shown: text => leadShown(text, bubble, fill) } });
    const html = renderToStaticMarkup(React.createElement(view(t).PendingPromptEntries, { prompts: [{ id: 'l1', at: 1, text: '@总指挥 @开发 @开发 #2 号问题' }], receipts: () => said, lead: '总指挥', members: ['总指挥', '开发'] }));
    assert.deepEqual([...html.matchAll(/reading-room-mark">([^<]+)</g)].map(([, name]) => name), ['@总指挥', '@开发', '@开发 #2']);
    assert.match(html, / #2 号问题</);
  }
});

test('after a restart main’s record names the copy: sent again and taken back by its run, shown by its name, whoever has the number by then', async t => {
  const calls = [], team = await TEAM([run('one', 'developer', 1), run('later', 'developer#2', 5)]), waiting = randomUUID(), refused = randomUUID();
  stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { room: {
    withdraw: async (...args) => { calls.push(args.at(-1)); return { ok: true }; },
    send: async (_project, _terminal, input) => { calls.push(input.targets);
      return { ok: true, value: { messageId: input.messageId, deliveries: input.targets.map(target => ({ target, runId: 'x', status: 'delivered' })) } }; } } } }) });
  // Heard of by its member first, as the last run of the seat.
  knowRuns([['held', 'developer'], ['held', 'developer#2']]);
  for (const [id, status] of [[waiting, 'waiting'], [refused, 'failed']]) types.hearWords('t9', id,
    [{ target: { runId: 'plain' }, runId: 'plain', status: 'delivered' }, { target: { runId: 'held' }, runId: null, status }]);
  await mentions.withdrawFromRoom({ projectId: 'p', terminalId: 't9', messageId: waiting, seat: 'developer#2' });
  const target = types.copyTarget(team, { runId: types.runOf('t9', refused, 'developer#2') });
  assert.deepEqual([target.seat, target.name, target.copy.of], ['developer#2', '开发 #2', 'developer']);
  const { deliveries } = await mentions.sendToRoom({ projectId: 'p', terminalId: 't9', text: 'hi', targets: [target], resendOf: refused });
  assert.deepEqual([calls, deliveries.map(({ name, status }) => [name, status])], [[{ runId: 'held' }, [{ runId: 'held' }]], [['开发 #2', 'delivered']]]);
  assert.equal(types.runOf('t9', refused, 'developer'), undefined, 'a plain seat of the record is no run');
});

test('two runs are two people, also while both go by their member’s name: the word on one never settles the other', () => {
  knowRuns([['first', 'developer'], ['second', 'developer']]);
  const said = types.hearWords('t9', 'm', [{ target: { runId: 'first' }, runId: 'first', status: 'delivered' }, { target: { runId: 'second' }, runId: 'second', status: 'failed' }]);
  assert.deepEqual(said.map(({ target, status }) => [target.runId, status]), [['first', 'delivered'], ['second', 'failed']]);
});
