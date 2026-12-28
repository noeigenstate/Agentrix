// The owner's drafts to the roles across a switch whose window is loaded again, beside what main's room says of the messages they are: what the copy says,
// what comes back of it, and that main's newest word alone decides who is still on a draft. The real stores of one window, and main's real check of the copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { validHandoff } = require('../electron/features/native-session/validate.cjs');

const PICTURE = 'data:image/png;base64,AAAA', quote = { who: '前端', excerpt: 'the plan' };
const member = (seat, name, lastRunId = null) => ({ seat, name, model: 'm', agent: 'codex', running: [], lastRunId, billing: 'codex' });
const TEAM = [member('lead', '总指挥'), member('backend', '后端', 'run-b'), member('frontend', '前端')], [, BACKEND, FRONTEND] = TEAM, LEAD = { ...TEAM[0], lead: true };
// Main's record of a message: each member's word by its seat, or by its run ('run:…'); 'again' is a refusal main marked as sent again.
// Said in the conversation A, where the window begins, unless more says another.
const entryOf = (id, words, more) => ({ id, conversation: 'A', roomId: 't1', segmentId: 's1', turnId: null, at: 1, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '请核对' }], ...more,
  deliveries: Object.entries(words).map(([name, status]) => ({ target: name.startsWith('run:') ? { runId: name.slice(4) } : { seat: name }, runId: null,
    ...(status === 'again' ? { status: 'failed', resentAs: 'm9' } : { status }) })) });

// A window as it is loaded. read: main's answer to its first read of the room; push: what main tells later; copy: what it hands over, as main keeps it.
function openWindow(t) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window'), first = Promise.withResolvers(); let push;
  const room = { onEntries: listener => { push = listener; return () => {}; }, entries: () => first.promise, members: async () => ({ ok: true, value: TEAM }) };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { room } }) });
  t.after(() => { if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_, now) => now() };
  const load = rendererLoader({ react: hooks, './native-store.ts': {}, './native-bridge.ts': {} }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  const drafts = load('src/features/native-session/draft-handoff.ts'), { useRoomLive } = load('src/features/room/useRoomLive.ts');
  drafts.keepCards('t1', 'rs1', []); useRoomLive('p1', 't1');
  const told = (entries, more) => push({ projectId: 'p1', terminalId: 't1', conversation: 'A', entries, ...more });
  return { drafts, told, read: async (...entries) => { first.resolve({ ok: true, value: { entries, conversation: 'A' } }); for (let turn = 0; turn < 4; turn++) await Promise.resolve(); },
    copy() {
      const draft = structuredClone({ version: 1, ...drafts.carriable(drafts.forMain('t1', drafts.draftsOf('t1'), [])) });
      assert.equal(validHandoff({ handoff: { changeId: 1, draft } }), true); return draft;
    },
    restore(copy, team = TEAM) { drafts.restoreDrafts('t1', copy); if (drafts.needsTeam(drafts.draftsOf('t1'))) drafts.nameTargets('t1', team); },
    // Each draft as the owner reads it, the one in the box first.
    all: () => { const { box, unsent } = drafts.draftsOf('t1'); return [box, ...unsent].map(draft => view(draft, drafts.isUnsure('t1', draft))); },
    // A message the members refuse at once: its draft, among the unsent ones.
    refuse(targets, more) {
      const sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets, ...more }, targets.map(drafts.wayOf));
      targets.forEach(target => drafts.answerSend(sent, drafts.wayOf(target), 'refused')); return sent;
    } };
}
const view = ({ text, images, quote, targets, missing, nobody }, unsure) => [text, targets.map(({ name }) => name), quote?.excerpt ?? null, images.length, missing ?? 0, !!nobody, unsure];
const EMPTY = ['', [], null, 0, 0, false, false];

test('a queued send survives a reload without a draft until main says unknown, even if the room is read before the handoff', async t => {
  const before = openWindow(t), { drafts } = before, offered = drafts.draftsOf('t1').unsent;
  const { roomId } = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', quote, images: [PICTURE], targets: [BACKEND, FRONTEND] }, ['backend', 'frontend']);
  const say = backend => entryOf(roomId, { backend, frontend: 'delivered' });
  before.told([say('queued')]);
  assert.notEqual(drafts.draftsOf('t1').unsent, offered, 'the view must offer the changed copy even without another edit');
  const copy = before.copy();
  for (const early of [false, true]) {
    const next = openWindow(t);
    if (!early) next.restore(copy);
    await next.read(say('queued'));
    assert.deepEqual(next.all(), [EMPTY]);
    next.told([say('unknown')]);
    if (early) next.restore(copy); else next.told([say('unknown')]);
    if (next.drafts.needsTeam(next.drafts.draftsOf('t1'))) next.drafts.nameTargets('t1', TEAM);
    assert.deepEqual(next.all(), [EMPTY, ['请核对', ['后端'], 'the plan', 1, 0, false, true]]);
    next.told([say('delivered')]);
    assert.deepEqual(next.all(), [EMPTY]);
  }
});

for (const late of ['push', 'answer']) test(`a queued message that becomes unknown waits once for that member, until delivery is confirmed (late queued ${late})`, t => {
  const { drafts, told, all } = openWindow(t);
  const sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', quote, images: [PICTURE], targets: [BACKEND, FRONTEND] }, ['backend', 'frontend']);
  if (late === 'push') drafts.answerSend(sent, 'backend', 'queued'); else told([entryOf(sent.roomId, { backend: 'queued' })]);
  drafts.answerSend(sent, 'frontend', 'taken');
  drafts.keepCards('t1', 'rs2', []);
  const say = backend => told([entryOf(sent.roomId, { backend, frontend: 'unknown' })]);
  say('unknown'); say('unknown');
  assert.deepEqual(all(), [EMPTY, ['请核对', ['后端'], 'the plan', 1, 0, false, true]]);
  if (late === 'answer') drafts.answerSend(sent, 'backend', 'queued'); else say('queued');
  assert.deepEqual(all(), [EMPTY, ['请核对', ['后端'], 'the plan', 1, 0, false, true]]);
  say('delivered'); say('unknown');
  assert.deepEqual(all(), [EMPTY]);
});

test('every draft comes back whole and once, through two reloads: its words as written, its quote, whom it goes to, its pictures and what it lacks', t => {
  const seats = Array.from({ length: 7 }, (_, at) => member(`x-${String(at).repeat(24)}`, `x-${String(at).repeat(24)}`));
  const before = openWindow(t), { drafts } = before, add = more => drafts.setAside('t1', [{ ...drafts.blankDraft(), ...more }]);
  drafts.writeBox('t1', { text: '全员', targets: seats, images: [PICTURE] });
  add({ text: '> 手写一行', targets: [BACKEND] }); add({ text: '两边', quote, targets: [LEAD, FRONTEND] }); add({ text: '给总指挥', quote }); add({ text: '', missing: 2, targets: [BACKEND] });
  add({ text: '不知道给谁', nobody: true }); add({ targets: [LEAD] }); add({ text: '给总指挥', quote, targets: [LEAD] });
  const shown = before.all(), first = before.copy();
  assert.deepEqual([first.text, first.undelivered, first.rooms.map(({ key, images, ...room }) => room)], ['', [], [{ text: '全员', seats: seats.map(({ seat }) => seat), withLead: false, box: true },
    { text: '> 手写一行', seats: ['backend'], withLead: false }, { text: '两边', quote, seats: ['frontend'], withLead: true }, { text: '给总指挥', quote, seats: [], withLead: true },
    { text: '', seats: ['backend'], withLead: false, missingImages: 2 }, { text: '不知道给谁', seats: [], withLead: false },
    { text: '', seats: [], withLead: true }, { text: '给总指挥', quote, seats: [], withLead: true }]]);
  const next = openWindow(t); next.restore(first); assert.deepEqual(next.all(), shown);
  const last = openWindow(t); last.restore(next.copy()); assert.deepEqual(last.all(), shown);
});

test('a draft of a refused message stays that message until the owner changes it: by then it is their own, and main’s words on the first one leave it alone', async t => {
  for (const [name, patch] of Object.entries({ 'as it was': null, 'other words': { text: '我改了这条' }, 'one more': { targets: [BACKEND, FRONTEND] }, 'no quote': { quote: null } })) {
    const before = openWindow(t), { drafts } = before, { roomId } = before.refuse([BACKEND], { quote });
    drafts.takeUnsent('t1', drafts.draftsOf('t1').unsent[0].id); if (patch) drafts.writeBox('t1', patch);
    assert.deepEqual([before.copy().rooms[0].resendOf, drafts.draftsOf('t1').rooms.has(roomId)], patch ? [undefined, false] : [roomId, true], name);
    const own = before.all(), next = openWindow(t); next.restore(before.copy());
    await next.read(entryOf(roomId, { backend: 'again' }));
    assert.deepEqual(next.all(), patch ? own : [EMPTY], name);
  }
});

test('who is still on a restored draft is the same whether main’s record comes before the copy or after it, and who got the message is never offered it by an older word', async t => {
  for (const has of ['delivered', 'again']) for (const early of [true, false]) {
    const before = openWindow(t), { roomId } = before.refuse([BACKEND, FRONTEND]), next = openWindow(t), record = entryOf(roomId, { backend: has, frontend: 'failed' }, { earlier: true });
    if (early) await next.read(record);
    next.restore(before.copy()); if (!early) await next.read(record);
    next.told([entryOf(roomId, { backend: 'failed', frontend: 'failed' })]);
    assert.deepEqual(next.all(), [EMPTY, ['请核对', ['前端'], null, 0, 0, false, false]], `${has}, ${early ? 'before' : 'after'}`);
  }
});

test('a member main names by its seat and by a run of it is one person: on the draft once, off it by a word on either, and its run is known once the team is', async t => {
  const { drafts, told, all } = openWindow(t), back = (messageId, refused) => drafts.bringBack({ terminalId: 't1', messageId, text: '请核对', quote: null, missing: 1, refused });
  back('m1', [{ person: 'run:run-b', member: null }]);
  assert.deepEqual(all()[1], ['请核对', [], null, 0, 1, true, false], 'nobody knows the run yet');
  drafts.nameTargets('t1', TEAM); told([entryOf('m1', { 'run:run-b': 'again' })]); assert.deepEqual(all(), [EMPTY]);
  back('m2', [{ person: 'backend', member: BACKEND }]); back('m2', [{ person: 'backend', member: BACKEND }]);
  assert.deepEqual(all().slice(1).map(([, to]) => to), [['后端']]);
  told([entryOf('m2', { backend: 'failed', 'run:run-b': 'delivered' })]); assert.deepEqual(all(), [EMPTY]);
});

test('another conversation leaves the drafts as the owner’s own and nothing of the one before comes to them: no doubt, no late refusal, also of a message never seen', async t => {
  const { drafts, told, read, all, copy } = openWindow(t); await read(entryOf('m1', { backend: 'queued' }));
  const doubted = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '不确定', targets: [BACKEND] }, ['backend']); drafts.answerSend(doubted, 'backend', 'unknown');
  const waiting = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '在等', targets: [FRONTEND] }, ['frontend']); drafts.answerSend(waiting, 'frontend', null);
  assert.equal(all()[1].at(-1), true);
  told([], { replace: true, conversation: 'B' });
  const own = [EMPTY, ['不确定', ['后端'], null, 0, 0, false, false]]; assert.deepEqual(all(), own);
  told([doubted.roomId, waiting.roomId, 'm1', 'never-seen'].map(id => entryOf(id, { backend: 'failed', frontend: 'failed' })), { conversation: 'B' });
  assert.deepEqual([all(), [...drafts.draftsOf('t1').rooms], copy().rooms[0].resendOf], [own, [], undefined]);
});

test('main’s copy holds a hundred drafts of either kind: the oldest is the one it leaves out, whomever it is for', t => {
  const lead = text => ({ text }), role = text => ({ text, targets: [BACKEND] });
  for (const [oldest, newest] of [[role, lead], [lead, role]]) {
    const { drafts, copy } = openWindow(t);
    const sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), ...role('queued') }, ['backend']);
    drafts.answerSend(sent, 'backend', 'queued');
    drafts.setAside('t1', [...Array.from({ length: 60 }, (_, at) => oldest(`o${at}`)), ...Array.from({ length: 41 }, (_, at) => newest(`n${at}`))].map(more => ({ ...drafts.blankDraft(), ...more })));
    const { undelivered, rooms } = copy(), texts = [...undelivered, ...rooms].map(({ text }) => text);
    assert.deepEqual([texts.length, texts.includes('o0'), texts.includes('o1'), texts.includes('n40')], [100, false, true, true]);
  }
});

test('who may have a message already is kept member by member: once main says the one in doubt has it, the lead that refused it is in none', async t => {
  const before = openWindow(t), { drafts } = before, sent = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets: [BACKEND, LEAD] }, ['backend', drafts.LEAD]);
  drafts.answerSend(sent, 'backend', 'unknown'); drafts.answerSend(sent, drafts.LEAD, 'refused');
  assert.deepEqual(before.copy().rooms[0].unsure, { seats: ['backend'], withLead: false });
  const next = openWindow(t); next.restore(before.copy());
  assert.deepEqual(next.all()[1], ['请核对', ['总指挥', '后端'], null, 0, 0, false, true]);
  await next.read(entryOf(sent.roomId, { backend: 'delivered' }, { earlier: true }));
  assert.deepEqual(next.all()[1], ['请核对', ['总指挥'], null, 0, 0, false, false]);
});

test('a draft for a run nobody knows keeps the run across reloads, and goes to its member once the team has it: one draft, or none where they have the message', async t => {
  const before = openWindow(t);
  before.drafts.bringBack({ terminalId: 't1', messageId: 'm1', text: '请核对', quote: null, missing: 1, refused: [{ person: 'run:once-unknown', member: null, reason: '未收到' }] });
  assert.deepEqual(before.copy().rooms.map(({ seats, withLead, runs, resendOf }) => [seats, withLead, runs, resendOf]), [[[], false, ['once-unknown'], 'm1']]);
  const still = openWindow(t); still.restore(before.copy()); assert.deepEqual(still.all()[1], ['请核对', [], null, 0, 1, true, false], 'the team does not have it yet');
  for (const [word, left] of [['failed', [['请核对', ['后端'], null, 0, 1, false, false]]], ['delivered', []]]) {
    const next = openWindow(t); next.restore(still.copy(), [TEAM[0], { ...BACKEND, lastRunId: 'once-unknown' }]);
    await next.read(entryOf('m1', { 'run:once-unknown': word }, { earlier: true })); next.drafts.nameTargets('t1', TEAM);
    assert.deepEqual(next.all(), [EMPTY, ...left], word);
  }
});

test('a draft for a chosen copy crosses the switch by its run, beside other members and in a role’s inbox, and is only named by its number', async t => {
  const copy = (runId, seat, name) => ({ ...BACKEND, seat, name, copy: { runId, of: 'backend', title: 'x' } });
  const both = [copy('one', 'backend', '后端'), copy('two', 'backend#2', '后端 #2')], before = openWindow(t), { drafts } = before;
  drafts.writeBox('t1', { text: 'box', targets: [FRONTEND, ...both] });
  const doubted = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '请核对', targets: both }, both.map(drafts.wayOf));
  drafts.answerSend(doubted, 'run:one', 'refused'); drafts.answerSend(doubted, 'run:two', 'unknown');
  const queued = drafts.sendOut('t1', 'rs1', { ...drafts.blankDraft(), text: '排队', targets: both }, both.map(drafts.wayOf)); drafts.answerSend(queued, 'run:two', 'queued');
  const kept = before.copy();
  assert.deepEqual(kept.rooms.map(({ seats, runs, unsure }) => [seats, runs, unsure?.seats]),
    [[['backend', 'backend', 'frontend'], ['one', 'two'], undefined], [['backend', 'backend'], ['one', 'two'], ['run:two']], [['backend'], ['two'], undefined]]);
  const next = openWindow(t), runs = () => { const { box, unsent } = next.drafts.draftsOf('t1');
    return [box, ...unsent].map(({ targets }) => targets.map(target => target.copy?.runId ?? target.seat)); };
  next.restore(kept, [TEAM[0], { ...BACKEND, lastRunId: null, running: [{ runId: 'one', seat: 'backend' }, { runId: 'two', seat: 'backend#2' }] }, FRONTEND]);
  assert.deepEqual([runs(), next.all().map(([, names]) => names)], [[['one', 'two', 'frontend'], ['one', 'two']], [['后端', '后端 #2', '前端'], ['后端', '后端 #2']]]);
  await next.read(entryOf(doubted.roomId, { 'run:one': 'failed', 'run:two': 'delivered' }), entryOf(queued.roomId, { 'run:two': 'failed' }));
  assert.deepEqual(runs(), [['one', 'two', 'frontend'], ['one']], 'main’s word on one run settles that one alone; a late refusal is the room’s to say');
});

test('a chosen copy is named by its number in the draft whichever comes first: the draft, the team or the room’s records; its words and its message stay', async t => {
  const two = { ...BACKEND, seat: 'backend#2', name: '后端 #2', copy: { runId: 'two', of: 'backend', title: 'x' } }, before = openWindow(t);
  before.drafts.writeBox('t1', { text: '  写到一半', targets: [FRONTEND, two] });
  const { roomId } = before.refuse([two]), kept = before.copy(), team = [TEAM[0], { ...BACKEND, lastRunId: 'two' }, FRONTEND];
  const work = { id: 'dispatch:two', conversation: 'A', roomId: 't1', segmentId: 's1', turnId: null, at: 1, speaker: { kind: 'agent', role: 'role', seatId: 'backend#2', runId: 'two' }, blocks: [] };
  const steps = { draft: next => next.drafts.restoreDrafts('t1', structuredClone(kept)), records: next => next.read(work),
    team: next => { if (next.drafts.needsTeam(next.drafts.draftsOf('t1'))) next.drafts.nameTargets('t1', team); } };
  for (const order of ['draft team records', 'draft records team', 'records draft team']) {
    const next = openWindow(t), ids = [];
    for (const step of order.split(' ')) { await steps[step](next); if (step !== 'records' || ids.length) ids.push(next.drafts.draftsOf('t1').box.id); }
    const { box, unsent, rooms } = next.drafts.draftsOf('t1');
    assert.deepEqual([box, ...unsent].map(({ text, targets }) => [text, targets.map(({ seat, name, copy }) => [seat, name, copy?.runId])]),
      [['  写到一半', [['backend#2', '后端 #2', 'two'], ['frontend', '前端', undefined]]], ['请核对', [['backend#2', '后端 #2', 'two']]]], order);
    assert.deepEqual([new Set(ids).size, next.drafts.needsTeam(next.drafts.draftsOf('t1')), [...rooms.keys()]], [1, false, [roomId]], order);
  }
});
