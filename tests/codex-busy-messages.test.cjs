// Messages sent while Codex reviews or compacts: such a turn takes none (turn/steer is refused as activeTurnNotSteerable), so they wait
// in the session and go out once, in order, when it ends.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { waitFor } = require('../scripts/wait.mjs');

// The answers and notices of Codex 0.180 against a local service: a review is announced under a child turn with its own as the root.
const notSteerable = kind => ({ code: -32600, message: `cannot steer a ${kind} turn`,
  data: { message: `cannot steer a ${kind} turn`, codexErrorInfo: { activeTurnNotSteerable: { turnKind: kind } } } });
async function session(t, { silent = false, ...spec } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-busy-')), events = [], calls = [], held = new Map(), child = new EventEmitter();
  let turn = null, count = 0, email = 'one@example.test';
  const write = value => child.stdout.write(JSON.stringify(value) + '\n');
  const notify = (method, params) => write({ method, params: { threadId: 'thread', ...params } });
  const begin = kind => { turn = { id: `turn-${++count}`, kind }; return { id: turn.id, status: 'inProgress', items: [] }; };
  const end = (status = 'completed') => { const { id } = turn; turn = null; notify('turn/completed', { turn: { id, rootTurnId: id, status, items: [] } }); };
  const answers = {
    initialize: () => ({ result: { userAgent: 'codex/0.180.0' } }),
    'thread/start': () => ({ result: { thread: { id: 'thread', status: { type: 'idle' } }, cwd, model: 'model-a', reasoningEffort: 'medium',
      sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } }),
    'account/read': () => ({ result: { account: { type: 'chatgpt', email } } }),
    'review/start': () => ({ result: { turn: begin('review'), reviewThreadId: 'thread' } }),
    'thread/compact/start': () => { if (!silent) begin('compact'); return { result: {} }; },
    'turn/start': () => turn ? { error: { code: -32603, message: 'failed to submit turn input: ActiveTurnNotSteerable' } } : { result: { turn: begin('regular') } },
    'turn/steer': params => !turn ? { error: { code: -32600, message: 'no active turn to steer' } }
      : turn.kind === 'regular' ? { result: { turnId: params.expectedTurnId } } : { error: notSteerable(turn.kind) },
    // A review is stopped by its announced id alone.
    'turn/interrupt': ({ turnId }) => turnId === (turn?.kind === 'review' ? 'review-child' : turn?.id) ? { result: {} }
      : { error: { code: -32600, message: `expected active turn id ${turnId}` } },
  };
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const line of String(bytes).trim().split('\n')) {
      const { id, method, params = {} } = JSON.parse(line);
      if (id === undefined) continue;
      if (/^(?:thread|turn)\//.test(method) && method !== 'thread/start' && !params.threadId) { write({ id, error: { code: -32602, message: 'missing threadId' } }); continue; }
      if (['turn/start', 'turn/steer'].includes(method)) calls.push([method, params.clientUserMessageId]);
      const answer = answers[method]?.(params) ?? { result: {} };
      if (held.has(method)) { held.get(method).push(() => write({ id, ...answer })); continue; }
      write({ id, ...answer });
      if (method === 'turn/interrupt' && turn && !answer.error) end('interrupted');
      if (method === 'thread/compact/start' && turn) notify('turn/started', { turn: { id: turn.id, rootTurnId: turn.id } });
      if (method === 'review/start') notify('turn/started', { turn: { id: 'review-child', rootTurnId: turn.id } });
    }
    done();
  } });
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} })
    .create({ owner: 'gui', cwd, env: { CODEX_HOME: cwd }, ...spec }, event => events.push(event));
  t.after(async () => { await runtime.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  await runtime.start();
  const receipts = id => events.filter(event => event.type === 'input.receipt' && event.payload.clientMessageId === id).map(event => event.payload);
  return { runtime, events, calls, child, answers, held, notify, end, receipts, signIn: value => { email = value; },
    send: (id, text = id) => runtime.send({ clientMessageId: id, text }), last: id => receipts(id).at(-1),
    settled: (id, status) => waitFor(() => receipts(id).at(-1)?.status === status, `${id} is ${status}`) };
}
const statuses = (f, id) => f.receipts(id).map(({ status }) => status);

for (const command of ['/review', '/compact']) test(`messages sent during ${command} wait as queued and go out once, in order, when it ends`, async t => {
  const f = await session(t);
  await f.send('command', command);
  assert.deepEqual([(await f.send('one')).status, (await f.send('two')).status], ['queued', 'queued']);
  assert.deepEqual([f.calls.length, statuses(f, 'one'), statuses(f, 'two')], [0, ['queued'], ['queued']]);
  assert.equal(f.runtime.parkable().ok, false);
  await waitFor(() => f.runtime.snapshot().state === 'running', 'the turn is announced');
  f.end();
  const three = f.send('three');
  await Promise.all([f.settled('one', 'delivered'), f.settled('two', 'delivered'), three]);
  assert.deepEqual(f.calls, [['turn/start', 'one'], ['turn/steer', 'two'], ['turn/steer', 'three']]);
  assert.deepEqual([statuses(f, 'one'), f.events.some(({ payload }) => payload.content?.unsent)], [['queued', 'delivered'], false]);
});

test('a stop gives back what waits, with the reason, and nothing of it is sent afterwards', async t => {
  const f = await session(t);
  await f.send('command', '/review'); await f.send('one'); await f.send('two');
  await f.runtime.interrupt();
  for (const id of ['one', 'two']) assert.deepEqual([f.last(id).status, /^你停止了 Codex，这条消息没有发出/.test(f.last(id).reason)], ['rejected', true]);
  await f.send('three');
  assert.deepEqual(f.calls, [['turn/start', 'three']]);
  const kept = await session(t);
  await kept.send('command', '/review'); await kept.send('one');
  await kept.runtime.interrupt({ keepQueue: true });
  await kept.settled('one', 'delivered');
});

test('what waits comes back with its reason when the session closes or loses Codex', async t => {
  for (const leave of [f => f.runtime.close(), f => f.child.stdout.end()]) {
    const f = await session(t);
    await f.send('command', '/compact'); await f.send('one');
    void leave(f);
    await f.settled('one', 'rejected');
    assert.match(f.last('one').reason, /^Codex 的连接已断开，这条消息没有发出。请/);
    assert.equal(f.calls.length, 0);
  }
});

test('what waited goes out on no other account and under no looser permissions than when it was sent', async t => {
  const f = await session(t);
  await f.send('command', '/review'); await f.send('one');
  f.signIn('two@example.test'); f.notify('account/updated', { authMode: 'chatgpt' }); f.end();
  await f.settled('one', 'rejected');
  assert.match(f.last('one').reason, /^账号或计费方式在切换期间变了/);
  const spec = { permissions: 'config' }, g = await session(t, spec);
  await g.send('command', '/review'); await g.send('one');
  await g.runtime.runOptions({ permissions: 'full' }); g.end();
  await g.settled('one', 'rejected');
  assert.match(g.last('one').reason, /^权限在切换期间放宽了/);
  assert.deepEqual([f.calls, g.calls], [[], []]);
});

test('what waits comes back when the account changed before the one it was sent under could be read', async t => {
  const f = await session(t), unanswered = [];
  await f.send('command', '/review');
  await waitFor(() => f.runtime.snapshot().state === 'running', 'the turn is announced');
  f.held.set('account/read', unanswered);
  await f.send('one');
  assert.equal(unanswered.length, 1);
  f.signIn('two@example.test'); f.notify('account/updated', { authMode: 'chatgpt' });
  await waitFor(() => f.events.some(({ payload }) => payload.state === 'unavailable'), 'the change is read');
  f.held.clear(); unanswered.forEach(answer => answer()); f.end();
  await waitFor(() => f.last('one').status !== 'queued', 'the message is settled');
  assert.match(f.last('one').reason, /^账号或计费方式在切换期间变了/);
  await f.send('two');
  assert.deepEqual(f.calls, [['turn/start', 'two']]);
});

test('a model change that fails holds up nothing that waits', async t => {
  const f = await session(t);
  await f.send('command', '/review'); await f.send('one'); await f.send('two');
  await waitFor(() => f.runtime.snapshot().state === 'running', 'the turn is announced');
  f.answers['thread/settings/update'] = () => ({ error: { code: -32603, message: 'offline refusal' } });
  await assert.rejects(f.runtime.applyRouting({ model: 'model-b', effort: 'medium', fast: false }));
  await Promise.all([f.settled('one', 'delivered'), f.settled('two', 'delivered')]);
  assert.deepEqual(f.calls, [['turn/start', 'one'], ['turn/steer', 'two']]);
});

test('a turn Codex itself calls not steerable holds the message too, and a command that starts no turn holds nothing up', async t => {
  const f = await session(t);
  await f.send('zero');
  f.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', items: [] } });
  await waitFor(() => f.runtime.snapshot().state === 'idle', 'the first turn ends');
  f.notify('turn/started', { turn: { id: 'turn-9' } });
  await waitFor(() => f.runtime.snapshot().state === 'running', 'Codex starts a turn of its own');
  const refuse = f.child.stdin.write.bind(f.child.stdin);
  f.child.stdin.write = (bytes, ...rest) => { const { id, method } = JSON.parse(String(bytes));
    if (method !== 'turn/steer') return refuse(bytes, ...rest);
    f.child.stdout.write(JSON.stringify({ id, error: notSteerable('review') }) + '\n'); rest.at(-1)?.(); return true; };
  assert.equal((await f.send('one')).status, 'queued');
  f.end(); f.notify('turn/completed', { turn: { id: 'turn-9', status: 'completed', items: [] } });
  await f.settled('one', 'delivered');
  const quiet = await session(t, { silent: true, rpcTimeoutMs: 200 });
  await quiet.send('command', '/compact'); await quiet.send('one');
  await quiet.settled('one', 'delivered');
});
