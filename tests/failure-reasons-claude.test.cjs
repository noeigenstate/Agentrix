// What the owner reads when Claude Code did not take a message or did not finish a turn: the real reason and the next step.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { apiErrorText } = require('../electron/conversation-record.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const OLD = 'sk-ant-offline-reasons-old', NEW = 'sk-ant-offline-reasons-new';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };

// A session with the message `one` taken by Claude Code. `key`: the saved key, or null for the sign-in.
async function running(t, { key = null, recalls = false, answer, ...spec } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-reasons-')), events = [];
  const fake = fakeSdk({ auto: false, interruptResult: false, recalls, answer, ...(key ? {} : { preflightSource: 'none', source: 'none', tokenSource: 'claude.ai' }) });
  // Each query reports the credential it was given.
  const query = fake.sdk.query;
  fake.sdk.query = input => ({ ...query(input), initializationResult: async () => ({ account: keyOf(input)
    ? { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } : { apiKeySource: 'none', tokenSource: 'claude.ai' } }) });
  const runtime = createClaudeRuntime({ directory, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'offline-only' });
  if (key) runtime.credentials.save(key);
  t.after(async () => { await runtime.close(); await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }); });
  const session = runtime.create({ owner: 'gui', agent: 'claude', cwd: directory, env: { PATH: '' }, projectId: 'p', terminalId: randomUUID(),
    runtimeSessionId: randomUUID(), ...spec }, event => events.push(event));
  const of = type => events.filter(event => event.type === type).map(event => event.payload);
  const send = id => session.send({ clientMessageId: id, text: id });
  await session.start(); await send('one');
  await waitFor(() => of('routing.updated').length, 'the first turn is under way');
  return { fake, runtime, session, events, of, send, inputs: () => fake.inputs.map(input => input.uuid), keys: () => fake.calls.map(keyOf),
    receipts: id => of('input.receipt').filter(row => row.clientMessageId === id).map(({ status, reason }) => reason ? [status, reason] : [status]),
    refuse: (error, text) => fake.emit({ type: 'assistant', uuid: randomUUID(), error, user_message_uuid: 'one', message: { model: '<synthetic>', content: [{ type: 'text', text }] } }),
    async end(fields = { is_error: true, terminal_reason: 'api_error' }, id = 'one') {
      const ends = of('turn.completed').length;
      fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: id, user_message_uuids: [id], subtype: 'success', queued_turn_count: 0, total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, ...fields });
      await waitFor(() => of('turn.completed').length > ends, 'the turn ends');
      return of('turn.completed').at(-1);
    } };
}
const keyOf = call => call.options.env.ANTHROPIC_API_KEY ?? null;
const DONE = { terminal_reason: 'completed' };

const NETWORK = 'Claude Code 连接不上服务。请检查网络或代理后再发送。', MODEL = 'Claude Code 用不了所选的模型。请换一个模型后再发送。';
const BUSY = 'Claude 服务繁忙，Claude Code 没能完成这一轮。请稍后再发送。';
for (const [name, error, text, words] of [
  ['an expired sign-in', 'authentication_failed', 'Please run /login · API Error: 401 {"error":{"message":"OAuth token has expired"}}', 'Claude Code 没有登录或登录已过期。请在终端运行 claude 重新登录后再发送。'],
  ['no network', 'unknown', 'Unable to connect to API (ECONNREFUSED)', NETWORK],
  ['a proxy that is down', 'server_error', 'API Error: Connection error.', NETWORK],
  ['an unavailable model', 'model_not_found', "There's an issue with the selected model (claude-x). It may not exist or you may not have access to it.", MODEL],
  ['an overload', 'overloaded', 'API Error: 529 Overloaded', BUSY],
]) test(`${name} is told in its own words at the end of the turn, and Claude's error reply stays out of the conversation`, async t => {
  const f = await running(t);
  f.refuse(error, text);
  const { status, error: failed, message } = await f.end();
  assert.deepEqual([status, failed, message], ['failed', words, words]);
  assert.equal(f.of('item.upsert').some(item => item.kind === 'agent-message'), false);
});

test('a refused saved key and a server that is signed out name what to renew', async t => {
  const f = await running(t, { key: OLD });
  f.refuse('authentication_failed', 'Invalid API key · Please run /login');
  assert.equal((await f.end()).message, 'Claude Code 用的 API 密钥无效或已失效。请在设置里更换密钥。');
  const { replyFailure } = require('../electron/features/claude-sdk/failure-words.cjs');
  assert.match(replyFailure({ error: 'authentication_failed' }, { remote: true }), /SSH 项目的终端里运行 claude/);
});

test('an error with no words of its own shows the provider’s message, masked and on one line; one the turn got past is no reason', async t => {
  const f = await running(t), general = 'API 请求失败，本轮未能完成。';
  f.refuse('invalid_request', `API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"tool schema is wrong\\nsee https://proxy.corp.example/x for someone@example.com, ${NEW}"},"request_id":"req_011abc"}`);
  const { message } = await f.end();
  assert.match(message, /^Claude Code 没能完成这一轮，请看原因后再发送：tool schema is wrong/);
  assert.doesNotMatch(message, /corp\.example|someone@|sk-ant|req_011|[{}\n]/);
  const past = await running(t);
  past.refuse('overloaded', 'API Error: 529 Overloaded');
  past.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'one', message: { id: 'r', model: 'fake-model', content: [{ type: 'text', text: 'ok' }] } });
  assert.equal((await past.end()).message, general);
  const own = await running(t);
  own.refuse('overloaded', 'API Error: 529 Overloaded');
  assert.equal((await own.end({ is_error: true, terminal_reason: 'prompt_too_long' })).message, '输入超过上下文长度，本轮未能完成。', 'an end with words of its own keeps them');
});

test('the terminal conversation tells the same causes', () => {
  const told = (error, text) => apiErrorText({ error, message: { content: [{ type: 'text', text }] } });
  assert.deepEqual([told('unknown', 'API Error: Connection error.'), told('model_not_found', 'x'), told('overloaded', 'x'), told('unknown', 'x')],
    [NETWORK, MODEL, BUSY, 'API 请求失败，本轮未能完成。']);
});

test('a used-up plan window is told as such, and what waited comes back with that reason and the reset time', async t => {
  const f = await running(t), at = new Date(Date.now() + 3600_000), time = [at.getHours(), at.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
  const words = 'Claude Code 的五小时额度已用完，请等恢复后再发送。';
  await f.send('two');
  f.fake.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(at / 1000) } });
  f.refuse('rate_limit', "You've hit your session limit");
  assert.equal((await f.end()).message, words);
  const { notice } = f.of('limits.updated').at(-1);
  assert.deepEqual([notice.message, notice.resetsAtMs], [words, Math.floor(at / 1000) * 1000], 'the window adds the time to the notice itself');
  await waitFor(() => f.receipts('two').at(-1)[0] === 'rejected', 'the waiting message comes back');
  const [, reason] = f.receipts('two').at(-1);
  assert.ok(reason.startsWith(words) && reason.endsWith(`${time} 恢复。`), reason);
  await assert.rejects(f.send('three'), { code: 'rate_limited', message: reason });
});

test('Claude Code that dies in a turn tells its exit and last output; what counts as unknown stays', async t => {
  const f = await running(t, { key: OLD });
  f.fake.calls[0].options.stderr(`fatal: out of memory\nkey ${OLD} at ${os.homedir()}\n`);
  f.fake.fail(Object.assign(new Error('Claude Code process exited with code 3'), { errorClass: 'process_exited_nonzero', exitCode: 3 }));
  await waitFor(() => f.of('turn.completed').length, 'the turn ends');
  const { status, error, message } = f.of('turn.completed')[0];
  assert.deepEqual([status, error], ['unknown', null]);
  assert.match(message, /^Claude Code 意外退出（退出码 3），请重新连接后继续。错误输出：fatal: out of memory/);
  assert.equal(message.includes(OLD) || message.includes(os.homedir()) || message.includes('尚未发送'), false);
  assert.deepEqual([f.of('error').at(-1).code, f.of('error').at(-1).message], ['sdk_failed', message]);
  assert.deepEqual(f.receipts('one').at(-1), ['unknown']);

  const ended = await running(t);
  ended.fake.end();
  await waitFor(() => ended.of('turn.completed').length, 'the turn ends');
  assert.equal(ended.of('turn.completed')[0].message, 'Claude Code 的连接断开了，请重新连接后继续。');
});

test('a message sent after the key changed in a running turn waits for its end and goes on the new key, in order', async t => {
  const f = await running(t, { key: OLD });
  await f.send('before');
  f.runtime.credentials.save(NEW);
  assert.deepEqual([(await f.send('two')).status, (await f.send('three')).status], ['queued', 'queued']);
  await waitFor(() => f.inputs().length === 2, 'what was sent before the change');
  await f.end(DONE);
  assert.deepEqual([f.fake.calls.length, f.fake.closes.length], [1, 0], 'the query still has the message it took before the change');
  f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'before', message: { id: 'b', model: 'fake-model', content: [{ type: 'text', text: 'ok' }] } });
  await f.end(DONE, 'before');
  await waitFor(() => f.inputs().length === 4, 'the waiting messages');
  assert.deepEqual([f.inputs(), f.keys()], [['one', 'before', 'two', 'three'], [OLD, NEW]]);
  assert.equal(typeof f.fake.calls[1].options.resume, 'string', 'in the same conversation');
  assert.equal(f.of('input.receipt').some(({ status }) => status === 'rejected' || status === 'unknown'), false);
});

test('a limit of the old key does not return a message that waits for the new one', async t => {
  const f = await running(t, { key: OLD });
  f.runtime.credentials.save(NEW);
  await f.send('two');
  f.refuse('billing_error', 'Credit balance is too low');
  await f.end();
  await waitFor(() => f.inputs().length === 2, 'the waiting message');
  assert.deepEqual([f.inputs(), f.keys()], [['one', 'two'], [OLD, NEW]]);
});

test('a plain interrupt or a seat change keeps the message that waits for the new key', async t => {
  for (const act of [f => f.session.interrupt(), f => f.session.applyRouting({ model: 'next', effort: 'low', fast: false })]) {
    const f = await running(t, { key: OLD });
    f.runtime.credentials.save(NEW);
    await f.send('two');
    const acting = act(f);
    await f.end({ is_error: true, subtype: 'error_during_execution' });
    await acting;
    await waitFor(() => f.receipts('two').at(-1)[0] === 'delivered', 'the waiting message');
    assert.deepEqual([f.keys(), f.inputs()], [[OLD, NEW], ['one', 'two']]);
  }
});

test('background work keeps its query and key, and the message that waited goes on in it; a role’s waiting message takes the new key', async t => {
  const f = await running(t, { key: OLD });
  f.fake.emit({ type: 'system', subtype: 'task_started', task_id: 'task', run_id: 'job', is_backgrounded: true });
  f.runtime.credentials.save(NEW);
  await f.send('two');
  assert.deepEqual(f.inputs(), ['one'], 'not within the turn');
  await f.end(DONE);
  await waitFor(() => f.inputs().length === 2, 'the waiting message');
  assert.deepEqual([f.keys(), f.fake.closes.length], [[OLD], 0]);
  const role = await running(t, { key: OLD, owner: 'dispatch', runId: 'run' });
  role.runtime.credentials.save(NEW);
  await role.send('two');
  await role.end(DONE);
  await waitFor(() => role.inputs().length === 2, 'the role’s waiting message');
  assert.deepEqual(role.keys(), [OLD, NEW]);
});

test('a stop, a close, a death and a failed start each give the waiting message back with a reason', async t => {
  const waiting = async (act, reason) => {
    const f = await running(t, { key: OLD });
    f.runtime.credentials.save(NEW);
    await f.send('two');
    await act(f);
    await waitFor(() => f.receipts('two').length > 1, 'the message comes back');
    assert.equal(f.receipts('two').at(-1)[0], 'rejected');
    assert.match(f.receipts('two').at(-1)[1], reason);
    assert.deepEqual(f.inputs(), ['one']);
  };
  await waiting(f => { const stop = f.session.interrupt({ keepQueue: false }); return f.end({ is_error: true, subtype: 'error_during_execution' }).then(() => stop); }, /^你停止了 Claude Code/);
  await waiting(f => f.session.close(), /^和 Claude Code 的会话已结束/);
  await waiting(async f => f.fake.fail(new Error('lost')), /连接断开/);
  await waiting(async f => {
    f.fake.sdk.query = () => { throw Object.assign(new Error('x'), { errorClass: 'process_exited_nonzero', exitCode: 7 }); };
    await f.end(DONE);
  }, /退出码 7/);
});

// Bundled Claude Code 2.1.332: a stop that finds messages no turn has started drops them, says so in its answer and sends no result.
const QUEUED = { ...DONE, queued_turn_count: 1 }, reached = (f, count) => waitFor(() => f.inputs().length === count, `${count} messages reach Claude Code`);
const state = f => f.of('session.state').at(-1).state, stopped = ['rejected', '你停止了 Claude Code，这条消息没有发送。需要时请再发送一次。'];
const stop = f => f.session.interrupt({ keepQueue: false });

test('a stop between two turns gives back the messages Claude Code dropped and lets later ones go, although no result follows', async t => {
  for (const background of [false, true]) {
    const answer = Promise.withResolvers(), f = await running(t, { recalls: true, answer: answer.promise });
    if (background) f.fake.emit({ type: 'system', subtype: 'task_started', task_id: 'task', run_id: 'job', is_backgrounded: true });
    await f.send('two'); await reached(f, 2);
    await f.end(QUEUED);
    const stopping = stop(f);
    await f.send('three'); await f.send('four');
    assert.deepEqual(f.inputs(), ['one', 'two'], 'what comes during the stop waits for it');
    answer.resolve();
    await stopping;
    assert.deepEqual(f.receipts('two').at(-1), stopped);
    await reached(f, 4);
    assert.deepEqual([f.inputs().slice(2), f.fake.calls.length, f.fake.closes.length, f.of('turn.completed').length], [['three', 'four'], 1, 0, 1]);
    await f.end({ ...DONE, user_message_uuids: ['three', 'four'] }, 'four');
    assert.deepEqual([state(f), f.of('turn.completed').length], ['idle', 2]);
  }
});

test('a result that follows such a stop late ends no new turn and settles nothing twice', async t => {
  const f = await running(t, { recalls: true });
  await f.send('two'); await reached(f, 2);
  await f.end(QUEUED);
  await stop(f);
  assert.deepEqual([state(f), f.receipts('two').at(-1)], ['idle', stopped]);
  await stop(f);
  await f.send('three'); await reached(f, 3);
  const told = f.receipts('two').length, usage = f.of('usage.updated').length, late = { is_error: true, subtype: 'error_during_execution', terminal_reason: 'aborted_streaming', total_cost_usd: 0, modelUsage: {} };
  f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuids: ['two'], ...late });
  f.fake.emit({ type: 'result', uuid: randomUUID(), ...late });
  await waitFor(() => f.of('usage.updated').length === usage + 2, 'both late results are read');
  assert.deepEqual([state(f), f.of('turn.completed').length, f.receipts('two').length], ['running', 1, told]);
  await f.end(DONE, 'three');
  assert.deepEqual([state(f), f.of('turn.completed').length, f.receipts('three').at(-1)], ['idle', 2, ['consumed']]);
  // A message Claude Code did start, and that failed before anything named it, still ends its own turn after such a stop.
  await f.send('four'); await f.send('five'); await reached(f, 5);
  await stop(f);
  await f.send('six'); await reached(f, 6);
  f.fake.emit({ type: 'command_lifecycle', command_uuid: 'six', state: 'started', uuid: randomUUID() });
  f.fake.emit({ type: 'result', uuid: randomUUID(), ...late, terminal_reason: 'turn_setup_failed' });
  await waitFor(() => f.of('turn.completed').length === 4, 'the failed turn ends');
  assert.equal(state(f), 'idle');
});

test('a turn that ends without naming its message settles the one Claude Code had started, so a later stop between turns lets the next go', async t => {
  const f = await running(t, { recalls: true }), settled = id => f.receipts(id).filter(([status]) => !['queued', 'delivered'].includes(status));
  const started = id => f.fake.emit({ type: 'command_lifecycle', command_uuid: id, state: 'started', uuid: randomUUID() });
  const nameless = { user_message_uuid: undefined, user_message_uuids: undefined, is_error: true, subtype: 'error_during_execution', terminal_reason: 'turn_setup_failed' };
  await f.end(DONE);
  await f.send('two'); await reached(f, 2);
  started('two');
  await f.end(nameless);
  assert.deepEqual([state(f), settled('two')], ['idle', [['consumed']]]);
  await f.send('three'); await f.send('four'); await f.send('five'); await reached(f, 5);
  started('three'); started('four');
  await f.end(QUEUED, 'three');
  assert.deepEqual([state(f), settled('four')], ['running', []], 'a result that names an earlier message leaves the started one to its own turn');
  await f.end({ ...nameless, queued_turn_count: 1 });
  assert.deepEqual([settled('four'), settled('five')], [[['consumed']], []], 'what was not announced as started is not settled');
  await stop(f);
  await f.send('six'); await reached(f, 6);
  await f.end(DONE, 'six');
  assert.deepEqual([f.inputs().at(-1), state(f), f.fake.calls.length], ['six', 'idle', 1]);
  assert.deepEqual(['one', 'two', 'three', 'four', 'five', 'six'].map(settled), [...Array(4).fill([['consumed']]), [stopped], [['consumed']]]);
});

test('a stop in a running turn gives the dropped message back at once, and that turn’s own result ends it once, whatever it counts as queued', async t => {
  const f = await running(t, { recalls: true });
  f.fake.emit({ type: 'system', subtype: 'task_started', task_id: 'task', run_id: 'job', is_backgrounded: true });
  await f.send('two'); await reached(f, 2);
  const stopping = stop(f);
  await waitFor(() => f.receipts('two').at(-1)[0] === 'rejected', 'the answer gives it back');
  assert.deepEqual([f.receipts('two').at(-1), f.of('turn.completed').length], [stopped, 0]);
  await f.end(QUEUED);
  await stopping;
  assert.deepEqual([state(f), f.of('turn.completed').length, f.receipts('two').length], ['idle', 1, 3]);
});

test('a stop that drops the message whose turn the session had begun ends that turn as stopped', async t => {
  const f = await running(t, { recalls: true });
  await f.end(DONE);
  await f.send('two'); await f.send('three'); await reached(f, 3);
  await stop(f);
  assert.deepEqual([f.of('turn.completed').at(-1).status, f.of('turn.completed').length, state(f)], ['interrupted', 2, 'idle']);
  assert.deepEqual([f.receipts('two').at(-1), f.receipts('three').at(-1)], [stopped, stopped]);
});

test('a message that waits for a new key comes back when the account or billing changes once more', async t => {
  const moved = ['rejected', '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。'];
  for (const change of [f => f.runtime.credentials.clear(), f => f.runtime.credentials.save(`${NEW}-2`), f => f.runtime.setBilling('subscription')]) {
    const f = await running(t, { key: OLD });
    f.runtime.credentials.save(NEW);
    f.session.policyChanged();
    await f.send('two');
    change(f);
    f.session.policyChanged();
    await f.end(DONE);
    await waitFor(() => state(f) === 'idle', 'the turn is over');
    assert.deepEqual([f.receipts('two').at(-1), f.inputs(), f.fake.calls.length], [moved, ['one'], 1]);
  }
  // The new key's own start is refused: the session goes on with the sign-in, which is not what this message was sent on.
  const f = await running(t, { key: OLD }), { query } = f.fake.sdk;
  f.runtime.credentials.save(NEW);
  await f.send('two');
  f.fake.sdk.query = input => { if (keyOf(input) === NEW) throw new Error('Credit balance is too low'); return query(input); };
  await f.end(DONE);
  await waitFor(() => f.receipts('two').at(-1)[0] === 'rejected', 'the message comes back');
  assert.deepEqual([f.receipts('two').at(-1), f.inputs(), state(f)], [moved, ['one'], 'idle']);
});
