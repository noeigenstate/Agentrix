// The owner's answers from the list of questions. The IPC, the tracker, the native host and the router are the app's own; the CLI and, but for the last
// tests, the room are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { registerApplicationIpc } = require('../electron/app/application-ipc.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const noop = () => {}, project = { id: 'p', name: 'Work', kind: 'local', path: '/repo', terminals: [] };
const MEMBER = { kind: 'agent', role: 'role', seatId: 'qa', seatName: 'QA', runId: 'run' };

// take: what the CLI says to a message; files: where the questions are kept.
async function startApp(t, { positions, take = () => ({ status: 'consumed' }), files, roomHost = {}, lead = true } = {}) {
  const sessions = new Map(), handlers = {}, sent = [], app = { sent, sessions, quitting: false, handed: Promise.withResolvers() };
  let stream, observer;
  const cli = { facts: () => [], usage: { summary: () => ({}) }, create(spec, emit) {
    stream = createEventStream(spec, emit);
    const open = async () => { stream.provider('thread'); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'thread' }; };
    return { start: open, resume: open, close: async () => {}, status: () => ({ state: 'idle', reason: null, requests: [] }), snapshot: () => ({ ...stream.snapshot(), state: 'idle', requests: [] }),
      async send(message) { sent.push(message); app.handed.resolve(); return { clientMessageId: message.clientMessageId, ...await take(message, sent.length) }; } };
  } };
  const decisions = ownerDecisionsOf(sessions), store = { projects: [project], settings: {}, findTerminal: () => ({ project: { ...project, positions }, record: project }), setRestore: noop };
  if (files) decisions.keepIn({ ...files, has: () => true, closing: () => app.quitting, report: assert.fail });
  const nativeSpec = () => ({ owner: 'gui', projectId: 'p', terminalId: 'p', agent: 'claude', cwd: '/repo', kind: 'local' });
  const options = createNativeHost({ sessions, store, nativeSpec, adapterOf, path, send: noop, scheduleState: noop, broadcast: noop, report: error => { throw error; }, structuredEvent: noop,
    routing: { seatsInfo: () => ({}), leadOptions: () => null, launch: () => ({}), endSession: noop }, randomUUID: () => 'id' }).nativeRouterOptions('/tmp', cli, cli, { agy: cli });
  const router = createRouter({ ...options, settings: { get: () => ({}) }, claude: cli, resolveSpec: nativeSpec, prepareConversation: () => noop });
  if (lead) {
    const { runtimeSessionId } = await router.start('p', { agent: 'claude' });
    sessions.set('p', { terminalId: 'p', nativeStructured: true, status: 'agent', nativeRuntimeSessionId: runtimeSessionId });
  }
  const wiring = { sessions, store, nativeSessions: router, findProject: () => ({ ...project, positions }), t: text => text, report: assert.fail, window: null,
    createIpcAdapter: () => ({ listen: noop, handle(name, fn) { handlers[name] = async (...args) => {
      try { return { ok: true, value: await fn(...args) }; } catch (error) { return { ok: false, error: error.message }; }
    }; } }), roomHost: Object.assign(roomHost, { setOwnerDecisionObserver: next => { observer = next; roomHost.observer = next; } }) };
  registerApplicationIpc(new Proxy(wiring, { get: (known, key) => key in known ? known[key] : ['typedDrafts', 'rooms', 'waitStuckRole'].includes(key) ? undefined : noop }));
  t.after(() => router.close());
  return Object.assign(app, { decisions, router, observer,
    say: (text, itemId, more) => stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text, ...more } }, { itemId }),
    member: (text, key = 'role:handback:run') => { decisions.questions.hear('p', { key, at: 1, text, speaker: MEMBER }); decisions.observe(project, 'p', { key, at: 1, text, speaker: MEMBER }); },
    write: text => router.send('p', sessions.get('p').nativeRuntimeSessionId, { clientMessageId: text, text }, 'owner'),
    list: () => decisions.questions.of([project]).map(({ text, written }) => written ? `(${text})` : text),
    answer: (question, text = 'Blue') => handlers['owner-questions:answer'](decisions.questions.of([project]).find(item => item.text === question)?.id ?? question, text),
    settle: id => handlers['owner-questions:settle'](id) });
}
const TAKEN = { ok: true, value: null };

test('a lead\'s live message is listed; an answer goes to it under the question and settles that question and its mark alone', async t => {
  const app = await startApp(t);
  app.say('Is ??this?? fine?', 'mark'); app.say('@主人 Fine?', 'open'); app.say('@主人 Dropped?', 'gone', { discarded: true });
  app.say('@主人 Which colour?\n- red\n- blue', 'lead'); app.member('@Owner Which name?');
  assert.deepEqual(app.list().sort(), ['Fine?', 'Which colour?', 'Which name?']);
  assert.deepEqual(await app.answer('Which colour?'), TAKEN);
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].text, '> **总指挥**：\n> Which colour?\n\nBlue');
  assert.deepEqual(app.list().sort(), ['Fine?', 'Which name?']);
  assert.equal(app.decisions.get('p').id, 'role:handback:run', 'the member\'s mark stays');
  await app.write('by hand');
  assert.deepEqual([app.list().sort(), app.decisions.get('p')], [['(Fine?)', '(Which name?)'], null], 'a message by hand is a word on all of them');
});

test('with two positions the quote over an answer names the Researcher, who asked', async t => {
  const app = await startApp(t, { positions: { researcher: 'p', manager: 'm' } });
  app.say('@主人 Which colour?', 'lead');
  assert.deepEqual(await app.answer('Which colour?'), TAKEN);
  assert.equal(app.sent[0].text, '> **研究员**：\n> Which colour?\n\nBlue');
});

test('a second click never sends twice, while the first is on its way or after it was taken', async t => {
  const gate = Promise.withResolvers(), app = await startApp(t, { take: () => gate.promise });
  app.say('@主人 One?', 'one');
  const { id } = app.decisions.questions.of([project])[0], clicks = [app.answer(id), app.answer(id)];
  await app.handed.promise;
  assert.deepEqual(app.list(), ['One?'], 'it stays until the message is taken');
  gate.resolve({ status: 'queued' });
  assert.deepEqual([...await Promise.all(clicks), await app.answer(id)], [TAKEN, TAKEN, TAKEN]);
  assert.deepEqual([app.sent.length, app.list()], [1, []], 'a queued message settles it');
});

test('a refused answer keeps the question with the reason in words, and the next try goes as a new message', async t => {
  const said = [{ status: 'rejected', reason: 'input_rejected' }, { status: 'rejected', reason: '额度用完了。' }, { status: 'unknown' }, { status: 'consumed' }];
  const app = await startApp(t, { take: (_message, count) => said[count - 1] });
  app.say('@主人 One?', 'one');
  assert.deepEqual(await app.answer('One?'), { ok: false, error: '没有说明原因，请再发一次。' });
  assert.deepEqual(await app.answer('One?'), { ok: false, error: '额度用完了。' });
  assert.deepEqual([app.list(), app.decisions.get('p')?.excerpt], [['One?'], '@主人 One?']);
  assert.notEqual(app.sent[0].clientMessageId, app.sent[1].clientMessageId);
  const unsure = { ok: false, error: '上次投递中断，无法确认是否送达。' };
  assert.deepEqual([await app.answer('One?'), await app.answer('One?'), app.sent.length, app.list()], [unsure, unsure, 3, ['One?']], 'one that may have arrived is not sent again');
});

test('empty words, an unknown question and a lead that does not run are refused; settling needs no message', async t => {
  const app = await startApp(t, { lead: false });
  app.member('@主人 One?'); app.decisions.questions.hear('p', { key: 'l', at: 2, text: '@主人 Two?' });
  assert.equal((await app.answer('One?', '  ')).error, '消息是空的。请输入文字或附上图片再发送。');
  assert.equal((await app.answer('nothing')).error, '这条提问已经不在了。');
  assert.equal((await app.answer('Two?')).error, '总指挥没在运行，消息没有发出。请先启动总指挥，再发一次。');
  const [, { id }] = app.decisions.questions.of([project]);
  assert.deepEqual([await app.settle(id), await app.settle(id), app.list(), app.decisions.get('p')], [TAKEN, TAKEN, ['Two?'], null]);
  assert.equal((await app.answer(id)).error, '这条提问已经不在了。', 'a settled one is not answered');
});

test('a member gets its answer through the room; one that is gone gets it through the lead', async t => {
  const calls = [], roomHost = { target: { seat: 'qa' }, delivery: { status: 'waiting' }, answerTarget: async () => roomHost.target,
    async send(_project, terminalId, { messageId, text, targets }) {
      calls.push([targets, text]);
      roomHost.observer.clear(terminalId, { withLead: false }, messageId);
      return { deliveries: [roomHost.delivery] };
    } };
  const app = await startApp(t, { roomHost });
  app.member('@主人 A?\n\n@主人 B?\n\n@主人 C?');
  assert.deepEqual(await app.answer('A?'), TAKEN, 'mail that waits for an offline member is safe');
  assert.deepEqual([calls, app.list()], [[[[{ seat: 'qa' }], '> **QA**：\n> A?\n\nBlue']], ['B?', 'C?']]);
  roomHost.delivery = { status: 'failed', reason: '角色启动失败。' };
  assert.deepEqual([await app.answer('B?'), app.list()], [{ ok: false, error: '角色启动失败。' }, ['B?', 'C?']]);
  roomHost.target = null;
  assert.deepEqual([await app.answer('B?'), app.list(), app.sent.map(({ text }) => text)], [TAKEN, ['C?'], ['> **QA**：\n> B?\n\nBlue']]);
  assert.equal(app.decisions.get('p').id, 'role:handback:run', 'C is still open');
});

test('an answer on its way as the app crashed settles its question alone once the lead takes it after the restart', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-answer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = { file: path.join(directory, 'owner-questions.json'), listFile: path.join(directory, 'owner-question-list.json') }, never = new Promise(noop);
  const app = await startApp(t, { files, take: () => never });
  app.say('@主人 One?\n\n@主人 Two?', 'both');
  void app.answer('One?');
  await app.handed.promise;
  app.quitting = true;
  const next = await startApp(t, { files }), { id } = next.decisions.questions.of([project])[0];
  assert.deepEqual(next.list(), ['One?', 'Two?']);
  await next.router.send('p', next.sessions.get('p').nativeRuntimeSessionId, app.sent[0], 'owner');
  assert.deepEqual([next.list(), await next.answer(id), next.sent.length], [['Two?'], TAKEN, 1]);
});

test('the room says a member\'s whole handback to the owner once and none to the lead, names whom an answer goes to, and by which message the owner wrote', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-room-')), heard = [], marked = [], cleared = [], calls = new Map(), roles = [['lead', '总指挥'], ['qa', 'QA']].map(([id, name]) => ({ id, name, enabled: true }));
  const session = { terminalId: 'p', agent: 'claude', calls: { calls } }, ssh = { ...project, kind: 'ssh' }, team = { conductor: true, lead: 'lead', roles, effective: { qa: { model: 'sonnet' } } }, text = '@主人 A?\n- x\n- y';
  const host = createRoomHost({ history: { context: () => ({ project: ssh, session, cwd: root, terminalId: 'p', segmentId: 's', segmentIds: ['s'], lead: { kind: 'agent', role: 'lead', agent: 'claude' } }) },
    memory: { openProjectMemory: async (_project, op) => op === 'write' ? { available: true, accepted: true } : { available: true, entries: [], runs: [], rows: [], ...(op === 'room-handback' && { run: { answer_text: text } }) } },
    routing: () => ({ seatsInfo: () => team }), send: noop, report: assert.ifError, intervene: async () => ({ status: 'delivered' }) });
  t.after(async () => { await host.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  host.setOwnerDecisionObserver({ observe: (_project, id, said) => marked.push([id, said.key]), hear: (id, said) => heard.push([id, said.key, said.text, said.speaker.runId]), clear: (...args) => cleared.push(args) });
  const run = (key, more) => { const call = { key, dispatch: true, seat: 'qa', sourceAgent: 'claude', cwd: root, title: key, startedAt: 1, ...more }; calls.set(key, call); return call; };
  await host.observe(ssh, session, run('lead', { done: true, finishedAt: 4 }), { type: 'dispatch-end', id: 'lead' });
  for (let i = 0; i < 2; i++) await host.observe(ssh, session, run('done', { done: true, finishedAt: 5, toOwner: true }), { type: 'dispatch-end', id: 'done' });
  assert.deepEqual(heard, [['p', 'role:handback:done', text, 'done']]);
  assert.deepEqual(marked, [['p', 'role:handback:done']]);
  const target = speaker => host.answerTarget('p', 'p', speaker);
  assert.deepEqual(await target({ seatId: 'qa', runId: 'done' }), { seat: 'qa' });
  assert.deepEqual([await target({ seatId: 'lead' }), await target({ seatId: 'gone' }), await target({})], [null, null, null]);
  run('one'); run('two', { seat: 'qa#2' });
  assert.deepEqual([await target({ seatId: 'qa#2', runId: 'two' }), await target({ seatId: 'qa', runId: 'done' })], [{ runId: 'two' }, { seat: 'qa' }]);
  const messageId = '00000000-0000-4000-8000-000000000001';
  await host.send('p', 'p', { messageId, text: 'x', targets: [{ seat: 'qa' }] });
  assert.deepEqual(cleared, [['p', { withLead: false }, messageId]]);
  team.conductor = false;
  assert.equal(await target({ seatId: 'qa' }), null);
});
