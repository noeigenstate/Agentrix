'use strict';
// Main never returns a message it can deliver, and every message that does come back carries its reason (router.cjs).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { validEvent, validHandoff } = require('../electron/features/native-session/validate.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const fail = (code, message = code, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const picture = 'data:image/png;base64,iVBORw0KGgo=';

// A runtime that keeps what is sent during a turn in a queue, refuses an id it has seen, and gives its queue back on a plain stop.
function standIn(f, spec, emit) {
  const stream = createEventStream(spec, emit), seen = new Set(), row = { spec, sent: [], queue: [], interrupts: [], wakes: 0 };
  let state = 'stopped', parked = false;
  const receipt = (clientMessageId, status, reason) => stream.publish('input.receipt', { clientMessageId, status, ...(reason && { reason }) });
  const open = async () => {
    const error = f.failStart?.shift();
    if (error) throw error;
    state = 'idle'; stream.provider('thread'); stream.publish('session.state', { state, reason: null });
    return { providerSessionId: 'thread' };
  };
  Object.assign(row, { stream, runtime: {
    get parked() { return parked; }, status: () => ({ state, requests: [], reason: null }), snapshot: () => ({ ...stream.snapshot(), state, requests: [] }),
    activity: () => ({ known: true, count: 0 }), start: open, resume: open, prepareResume: () => ({ providerSessionId: 'thread' }),
    parkable: () => ({ ok: true }), async park() { parked = true; return true; },
    async wake() {
      row.wakes++; f.waking?.resolve(); await f.wakeGate?.promise;
      const error = f.failWake?.shift();
      if (error) { stream.publish('error', { code: String(error.code), message: 'told by the runtime', stage: 'startup' }); throw error; }
      parked = false;
    },
    async send({ clientMessageId: id, text }) {
      if (seen.has(id)) return { clientMessageId: id, status: 'rejected', reason: 'seen before' };
      if (f.refuse) return { clientMessageId: id, status: 'rejected', reason: f.refuse };
      seen.add(id);
      if (row.busy) { row.queue.push(id); receipt(id, 'queued'); await f.sendGate?.promise; return { clientMessageId: id, status: 'queued' }; }
      row.sent.push([spec.model ?? null, text]); receipt(id, 'consumed');
      return { clientMessageId: id, status: 'consumed' };
    },
    async interrupt(options) {
      row.interrupts.push(options);
      if (options?.keepQueue === false) for (const id of row.queue.splice(0)) {
        stream.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: id, clientMessageId: id, unsent: true } }, { itemId: id });
        receipt(id, 'rejected', '运行时的原因。');
      }
      if (row.busy) row.end('interrupted');
    },
    async applyRouting(target) { f.applying?.resolve(); await f.routeGate?.promise; if (f.failRoute) throw f.failRoute; spec.model = target.model; return target; },
    async applyMode() { f.applying?.resolve(); await f.modeGate?.promise; },
    async close() { state = 'stopped'; },
  }, begin() { row.busy = true; state = 'running'; stream.turn('turn'); stream.publish('turn.started', { origin: 'user', clientMessageId: null }); },
  end(status = 'completed') { row.busy = false; state = 'idle'; stream.publish('turn.completed', { status }); stream.turn(null); stream.publish('session.state', { state, reason: null }); },
  receipt });
  f.rows.push(row);
  return row.runtime;
}

async function pane(t, options = {}) {
  let clock = 1_000_000;
  const f = { rows: [], events: [], permissions: 'ask', ...options };
  const provider = { facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({}) }, create: options.create ?? ((spec, emit) => standIn(f, spec, emit)) };
  const router = f.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, now: () => clock,
    emit: event => { assert.ok(validEvent(event), event.type); f.events.push(event); }, ownerPermissions: () => f.permissions,
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: __dirname, env: {}, model: 'A' }) });
  t.after(() => router.close());
  f.sid = () => router.snapshot('t').runtimeSessionId;
  f.send = (id, source = 'owner', sid = f.sid()) => router.send('t', sid, { clientMessageId: id, text: id, images: [] }, source);
  f.receipts = id => f.events.filter(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id).map(({ payload }) => payload);
  f.errors = () => f.events.filter(({ type }) => type === 'error').length;
  f.unsent = () => f.events.filter(({ payload }) => payload.content?.unsent).map(({ itemId }) => itemId);
  f.sent = () => f.rows.flatMap(row => row.sent);
  f.park = async () => { clock += 3_600_000; router.focusChanged('t'); router.focusChanged(null); clock += 3_600_000; await f.rows[0].runtime.park(); assert.ok(router.isParked('t')); };
  if (!options.closed) await router.start('t', { agent: options.agent ?? 'claude' });
  return f;
}

test('a wake that fails gives every message that waited its own sentence, in the answer, the event and to a repeated id', async t => {
  const f = await pane(t, { failWake: [fail('spawn_failed', '找不到程序。请先安装。')] });
  await f.park();
  const refused = { status: 'rejected', reason: '找不到程序。请先安装。' };
  assert.deepEqual(await Promise.all([f.send('m1'), f.send('m2')]), [refused, refused]);
  assert.deepEqual([f.receipts('m1').at(-1).reason, f.receipts('m2').at(-1).reason, f.rows[0].wakes, f.errors()], [refused.reason, refused.reason, 1, 1]);
  assert.deepEqual(await f.send('m1'), { clientMessageId: 'm1', ...refused });
});

test('a start that fails gives the message that waited for it the sentence of that start', async t => {
  const f = await pane(t, { closed: true, agent: 'codex', failStart: [fail('rpc_timeout', 'rpc_timeout', { waitedMs: 30000 })] });
  const start = assert.rejects(f.router.start('t', { agent: 'codex' }));
  await waitFor(() => f.router.has('t'), 'the start is under way');
  await Promise.all([assert.rejects(f.send('m1'), { message: 'Codex 等了 30 秒仍没有回应，请重试。' }), start]);
});

test('a wake that fails for a passing reason is tried once more, by one try for all, and never for a lasting one or after a stop', async t => {
  const timeout = () => fail('rpc_timeout'), ok = await pane(t, { failWake: [timeout()] });
  await ok.park();
  assert.deepEqual((await Promise.all([ok.send('m1'), ok.send('m2')])).map(({ status }) => status), ['consumed', 'consumed']);
  assert.deepEqual([ok.sent().map(([, text]) => text), ok.rows[0].wakes, ok.errors()], [['m1', 'm2'], 2, 0], 'nothing is told of a try that was made good');
  for (const [failWake, wakes] of [[[timeout(), timeout(), timeout()], 2], [[fail('claude_login_required')], 1], [[fail('ENOENT')], 1], [[fail('rpc_timeout', 'rpc_timeout', { uncertain: true })], 1]]) {
    const code = failWake[0].code, f = await pane(t, { failWake });
    await f.park();
    assert.deepEqual(await f.send('m1'), { status: 'rejected', reason: code });
    assert.deepEqual([f.rows[0].wakes, f.errors(), f.sent()], [wakes, 1, []]);
  }
  const f = await pane(t, { failWake: [timeout()], wakeGate: Promise.withResolvers(), waking: Promise.withResolvers() });
  await f.park();
  const stopped = f.send('m1');
  await f.waking.promise;
  await f.router.interrupt('t', f.sid());
  f.wakeGate.resolve();
  assert.deepEqual([await stopped, f.rows[0].wakes], [{ status: 'rejected', reason: 'interrupted' }, 1]);
});

// How a change of the model goes: taken by the running process, or by the same conversation in a new one.
for (const reopens of [false, true]) test(`messages sent during a model change are sent once, in order, on the new model${reopens ? ' in the reopened conversation' : ''}`, async t => {
  const f = await pane(t, { routeGate: Promise.withResolvers(), applying: Promise.withResolvers(), failRoute: reopens && fail('refused') });
  const sid = f.sid(), change = f.router.applyRouting('t', { model: 'B' });
  await f.applying.promise;
  const held = [f.send('m1'), f.send('m2'), f.send('m1')];
  assert.equal((await f.send('n1', 'system')).reason, 'switch_in_progress', 'a notice still waits with main');
  assert.deepEqual(f.sent(), []);
  f.routeGate.resolve();
  await change;
  const late = f.send('m3', 'owner', sid);
  assert.deepEqual((await Promise.all([...held, late])).map(({ status }) => status), Array(4).fill('consumed'));
  assert.deepEqual([f.sent(), f.rows.length, f.unsent()], [[['B', 'm1'], ['B', 'm2'], ['B', 'm3']], reopens ? 2 : 1, []]);
});

test('a change that fails sends what it held on the old model, or gives it back with the reason once the conversation is gone', async t => {
  const start = async failRoute => {
    const f = await pane(t, { routeGate: Promise.withResolvers(), applying: Promise.withResolvers(), failRoute });
    const change = assert.rejects(f.router.applyRouting('t', { model: 'B' }));
    await f.applying.promise;
    return Object.assign(f, { change, held: f.send('m1') });
  };
  const kept = await start(fail('claude_invalid_model', '这个模型不可用。'));
  kept.routeGate.resolve();
  assert.deepEqual([(await kept.held).status, kept.sent()], ['consumed', [['A', 'm1']]]);
  const lost = await start(fail('refused'));
  lost.failStart = [fail('resume_failed', '上一段对话打不开。请新建对话。')];
  const second = lost.send('m2');
  lost.routeGate.resolve();
  const refused = { status: 'rejected', reason: '上一段对话打不开。请新建对话。' };
  assert.deepEqual([await lost.held, await second, lost.sent()], [refused, refused, []]);
  assert.equal(lost.receipts('m1').at(-1).reason, '上一段对话打不开。请新建对话。');
  await Promise.all([kept.change, lost.change]);
});

test('what a change holds comes back after a stop, a closed session or looser permissions, and stricter ones let it go', async t => {
  for (const [act, reason] of [[f => f.router.interrupt('t', f.sid()), 'interrupted'], [f => f.router.stop('t', f.sid()), 'session_closed'],
    [f => { f.permissions = 'full'; }, '权限在切换期间放宽了，这条消息没有发出。请确认后再发一次。'], [f => { f.permissions = 'ask'; }, undefined],
    [f => f.router.keyClear(), '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。']]) {
    const f = await pane(t, { routeGate: Promise.withResolvers(), applying: Promise.withResolvers(), permissions: 'risky' });
    const change = f.router.applyRouting('t', { model: 'B' }).catch(() => {});
    await f.applying.promise;
    const held = f.send('m1'), acted = Promise.resolve(act(f)).catch(() => {});
    f.routeGate.resolve();
    assert.equal((await held).reason, reason);
    assert.equal(f.sent().length, reason ? 0 : 1);
    await Promise.all([change, acted]);
  }
});

test('a model change during a wake holds what waited for it and sends it once on the new model', async t => {
  const f = await pane(t, { wakeGate: Promise.withResolvers(), waking: Promise.withResolvers() });
  await f.park();
  const held = [f.send('m1'), f.send('m2')];
  await f.waking.promise;
  const change = f.router.applyRouting('t', { model: 'B' });
  f.wakeGate.reject(fail('closed'));
  await change;
  assert.deepEqual((await Promise.all(held)).map(({ status }) => status), ['consumed', 'consumed']);
  assert.deepEqual([f.sent(), f.unsent()], [[['B', 'm1'], ['B', 'm2']], []]);
});

test('messages left unread by a model change are kept and sent under their own ids, before those sent during it', async t => {
  const f = await pane(t, { routeGate: Promise.withResolvers(), applying: Promise.withResolvers() }), [row] = f.rows;
  row.begin();
  assert.deepEqual([(await f.send('q1')).status, (await f.send('q2')).status], ['queued', 'queued']);
  const change = f.router.applyRouting('t', { model: 'B' });
  await f.applying.promise;
  const during = f.send('m3');
  f.routeGate.resolve();
  await Promise.all([change, during]);
  assert.deepEqual(f.sent(), [['B', 'q1'], ['B', 'q2'], ['B', 'm3']]);
  for (const id of ['q1', 'q2']) assert.deepEqual(f.receipts(id).map(({ status }) => status), ['queued', 'consumed']);
  assert.deepEqual([f.unsent(), f.events.filter(({ payload }) => payload.clientMessageId && !['q1', 'q2', 'm3'].includes(payload.clientMessageId))], [[], []]);
});

test('a message given back while its send is still open is sent once more, and the late answer says nothing of it', async t => {
  const f = await pane(t, { sendGate: Promise.withResolvers() });
  f.rows[0].begin();
  const sending = f.send('q1');
  await f.router.applyRouting('t', { model: 'B' });
  await waitFor(() => f.sent().length, 'the message goes out on the new model');
  f.sendGate.reject(fail('closed'));
  assert.deepEqual([(await sending).status, f.sent(), f.receipts('q1').map(({ status }) => status)], ['consumed', [['B', 'q1']], ['queued', 'consumed']]);
});

test('an owner stop gives back every unread message with its reason, a stop of the reply alone and a mode change keep them', async t => {
  const f = await pane(t), [row] = f.rows;
  row.begin();
  await f.send('q1');
  await f.router.interrupt('t', f.sid(), { keepQueue: true });
  assert.deepEqual([row.interrupts, row.queue], [[{ keepQueue: true }], ['q1']]);
  row.begin();
  await f.router.applyMode('t');
  assert.deepEqual([row.interrupts.at(-1), row.queue], [{ keepQueue: true }, ['q1']]);
  row.begin();
  await f.router.interrupt('t', f.sid());
  assert.deepEqual([row.interrupts.at(-1), f.receipts('q1').at(-1)], [{ keepQueue: false }, { clientMessageId: 'q1', status: 'rejected', reason: '运行时的原因。' }]);
  assert.deepEqual(await f.send('q1'), { clientMessageId: 'q1', status: 'rejected', reason: '运行时的原因。' });
  row.receipt('bare', 'rejected');
  assert.equal(f.receipts('bare').at(-1).reason, 'input_rejected', 'a refusal without a reason still names a code');
});

test('a message sent while the mode is being changed goes once the change is taken', async t => {
  const f = await pane(t, { modeGate: Promise.withResolvers(), applying: Promise.withResolvers() });
  const change = f.router.applyMode('t');
  await f.applying.promise;
  const held = f.send('m1');
  assert.deepEqual(f.sent(), []);
  f.modeGate.resolve();
  await change;
  assert.deepEqual([(await held).status, f.sent()], ['consumed', [['A', 'm1']]]);
});

test('Claude Code sends what a model change left unread once, on the new model, and closes its queue on an owner stop', async t => {
  // A stop's result names what the CLI had read, and says that more waits.
  const [first, second] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const read = { user_message_uuids: [first], queued_turn_count: 1 }, fake = fakeSdk({ auto: false, interruptResult: read });
  const sdk = { query(spec) { return Object.assign(fake.sdk.query(spec), { async setModel() {}, async applyFlagSettings() {} }); } };
  const f = await pane(t, { create: (spec, emit) => createClaudeSession(spec, emit, { loadSdk: async () => sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => 'sk-ant-offline-router-not-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } }) });
  const words = () => fake.inputs.map(({ message }) => message.content);
  await f.send(first);
  await waitFor(() => words().includes(first), 'the first message reaches the CLI');
  await f.send(second);
  await waitFor(() => words().includes(second), 'the second one waits in the CLI');
  await f.router.applyRouting('t', { model: 'B' });
  await waitFor(() => words().filter(text => text === second).length === 2, 'the unread message goes to the CLI again');
  assert.deepEqual([f.unsent(), f.receipts(second).some(({ status }) => status === 'rejected')], [[], false]);
  assert.equal(new Set(fake.inputs.map(({ uuid }) => uuid)).size, 3, 'the CLI hears it under an id it has not refused');
  read.user_message_uuids = [fake.inputs.at(-1).uuid];
  const third = '33333333-3333-4333-8333-333333333333';
  await f.send(third);
  await waitFor(() => words().includes(third), 'the third one waits in the CLI');
  await f.router.interrupt('t', f.sid());
  assert.ok(f.receipts(third).at(-1).status === 'rejected' && f.receipts(third).at(-1).reason, 'the stop gives it back and says so');
});

// A turn with a message waiting unread behind it, beside background work or not, on a Claude Code that can drop the message or not.
async function claudeTurn(t, { background, recalls }) {
  const [first, waiting] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'], asked = [];
  const fake = fakeSdk({ auto: false, init: false, interruptResult: { user_message_uuids: [first], queued_turn_count: recalls ? 0 : 1 } });
  const sdk = { query(spec) {
    const query = fake.sdk.query(spec);
    return Object.assign({ ...query }, { async interrupt(options) { asked.push(options); await query.interrupt();
      return options?.cancelQueued ? { still_queued: [], cancelled: [waiting] } : undefined; } });
  } };
  const f = await pane(t, { create: (spec, emit) => createClaudeSession(spec, emit, { loadSdk: async () => sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => 'sk-ant-offline-router-not-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } }) });
  const reached = id => waitFor(() => fake.inputs.some(({ uuid }) => uuid === id), `${id} reaches the CLI`);
  await f.send(first); await reached(first);
  fake.emit({ type: 'system', subtype: 'init', session_id: fake.sessionId, apiKeySource: 'ANTHROPIC_API_KEY', model: 'fake-model', ...(recalls && { capabilities: ['interrupt_cancel_queued_v1'] }) });
  if (background) fake.emit({ type: 'system', subtype: 'task_started', task_id: 'build', is_backgrounded: true });
  await f.send(waiting); await reached(waiting);
  return Object.assign(f, { fake, asked, waiting, reached });
}

for (const background of [true, false]) test(`an owner stop takes the waiting messages back from Claude Code and keeps its query${background ? ' and the background work' : ''}`, async t => {
  const f = await claudeTurn(t, { background, recalls: true }), next = '33333333-3333-4333-8333-333333333333';
  await f.router.interrupt('t', f.sid());
  assert.deepEqual([f.asked, f.receipts(f.waiting).at(-1).status, f.fake.closes.length], [[{ cancelQueued: true }], 'rejected', 0]);
  assert.match(f.receipts(f.waiting).at(-1).reason, /^你停止了 Claude Code/);
  assert.equal(f.router.snapshot('t').state, 'idle');
  await f.send(next); await f.reached(next);
  assert.equal(f.fake.calls.length, 1, 'the next message goes to the same query');
});

test('a Claude Code that cannot drop its queue keeps the waiting messages beside background work, and nothing says they came back', async t => {
  const f = await claudeTurn(t, { background: true, recalls: false });
  await f.router.interrupt('t', f.sid());
  assert.deepEqual([f.asked, f.fake.closes.length, f.unsent(), f.receipts(f.waiting).map(({ status }) => status)], [[undefined], 0, [], ['queued', 'delivered']]);
  f.fake.emit({ type: 'assistant', uuid: 'a2', user_message_uuid: f.waiting, message: { id: 'a2', content: [{ type: 'text', text: 'read' }] } });
  await waitFor(() => f.receipts(f.waiting).at(-1).status === 'consumed', 'Claude Code goes on with the message');
  const alone = await claudeTurn(t, { background: false, recalls: false });
  await alone.router.interrupt('t', alone.sid());
  assert.deepEqual([alone.fake.closes.length, alone.receipts(alone.waiting).at(-1).status], [1, 'rejected'], 'without background work its queue is closed');
});

test('a message that waits in Claude Code’s session for a cleared key comes back when another account signs in', async t => {
  for (const [account, status] of [['second', 'rejected'], ['first', 'delivered']]) {
    let version = 1;
    const [first, waiting] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'], fake = fakeSdk({ auto: false });
    const f = await pane(t, { create: (spec, emit) => createClaudeSession(spec, emit, { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath,
      credentialVersion: () => version, credentials: { read: () => 'sk-ant-offline-router-not-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } }) });
    const signedIn = accountScopeId => f.router.holdLimits('p', { claude: { accountScopeId } });
    signedIn('first');
    await f.send(first);
    await waitFor(() => fake.inputs.length === 1, 'the first message reaches the CLI');
    version = 2;
    await f.send(waiting);
    signedIn(account);
    fake.emit({ type: 'result', uuid: 'r1', user_message_uuids: [first], subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, total_cost_usd: 0, modelUsage: {} });
    await waitFor(() => f.receipts(waiting).at(-1).status === status, 'the waiting message is settled');
    assert.equal(fake.inputs.length, status === 'rejected' ? 1 : 2);
    if (status === 'rejected') assert.match(f.receipts(waiting).at(-1).reason, /^账号或计费方式在切换期间变了/);
  }
});

test('/new waits for a message on its way, held, waking or queued', async t => {
  const f = await pane(t, { wakeGate: Promise.withResolvers(), waking: Promise.withResolvers() }), refused = /还有消息没有送达/;
  await f.park();
  const sending = f.send('m1');
  await f.waking.promise;
  await assert.rejects(f.router.newConversation('t', f.sid()), refused);
  f.wakeGate.resolve();
  await sending;
  f.rows[0].receipt('q1', 'queued');
  await assert.rejects(f.router.newConversation('t', f.sid()), refused);
  f.rows[0].receipt('q1', 'consumed');
  await f.router.newConversation('t', f.sid());
  assert.deepEqual([f.sent().length, f.rows.length], [1, 2]);
});

test('a refused request names what is wrong with it, and an event without its pictures says how many', () => {
  const handles = new Map(), sent = [];
  registerIpc({ handle: (name, run) => handles.set(name, run), router: { send: (...args) => sent.push(args) }, settings: {}, claude: {} });
  const send = (text, images) => () => handles.get('native:send')('t', 's', 'm', text, images);
  for (const [text, images, words] of [['x'.repeat(262145), undefined, /引用的内容太长/], ['a\0', undefined, /控制字符/], ['', undefined, /消息是空的/], ['', [], /消息是空的/],
    ['x', ['data:image/png;base64,'], /图片是空的/], ['x', ['data:image/gif;base64,AAAA'], /格式不支持/], ['x', Array(9).fill(picture), /最多附 8 张/],
    ['x', [`data:image/png;base64,${'A'.repeat(10 * 1024 * 1024)}`], /图片太大/], [7, undefined, /无效的原生会话请求/]]) assert.throws(send(text, images), words);
  send('', [picture])();
  assert.equal(sent.length, 1);
  const events = [], stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 't', runtimeSessionId: 's' }, event => events.push(event));
  const large = `data:image/png;base64,${'A'.repeat(600 * 1024)}`;
  stream.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: '', images: [large, large] } }, { itemId: 'm' });
  assert.partialDeepStrictEqual(events[0].payload.content, { images: [], imagesOmitted: true, missingImages: 2 });
  stream.publish('input.receipt', { clientMessageId: 'm', status: 'rejected', reason: '长'.repeat(5000) });
  assert.deepEqual([events[1].payload.reason.length, validEvent(events[1])], [2000, true]);
  assert.equal(validEvent({ ...events[1], payload: { ...events[1].payload, reason: '长'.repeat(2001) } }), false);
  const handoff = reason => ({ handoff: { changeId: 1, draft: { version: 0, text: '', images: [], undelivered: [{ clientMessageId: 'm', text: 'x', images: [], reason }] } } });
  assert.deepEqual([validHandoff(handoff('原因。')), validHandoff(handoff('长'.repeat(2001)))], [true, false]);
});
