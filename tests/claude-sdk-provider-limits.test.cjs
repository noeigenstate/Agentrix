const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { timeoutScale } = require('../scripts/wait.mjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };
function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-provider-')), bus = new EventEmitter(), events = [];
  const fake = fakeSdk({ uniqueSessions: true, ...options });
  const original = fake.sdk.query;
  fake.sdk.query = spec => ({ ...original(spec), getContextUsage: async () => ({ model: 'fake-model', totalTokens: 1 }) });
  const runtime = createClaudeRuntime({ directory, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'offline-only' });
  runtime.credentials.save('sk-ant-offline-provider-fixture');
  t.after(async () => { await runtime.close(); await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5 }); });
  const wait = predicate => new Promise(resolve => {
    const listener = event => { if (predicate(event)) { bus.off('event', listener); resolve(event); } };
    bus.on('event', listener);
  });
  const create = (owner = 'gui', extra = {}) => runtime.create({ owner, agent: 'claude', cwd: directory, env: { PATH: '' }, projectId: 'p',
    terminalId: randomUUID(), runtimeSessionId: randomUUID(), ...extra }, event => { events.push(event); bus.emit('event', event); });
  const send = async (session, id = randomUUID()) => {
    const completed = wait(event => event.runtimeSessionId === session.snapshot().runtimeSessionId && event.type === 'turn.completed');
    await session.send({ clientMessageId: id, text: 'offline input' }); await completed;
  };
  return { directory, runtime, fake, create, events, wait, send };
}

// A turn the provider refused for good, as the CLI reports it.
async function refuse(f, session, error, text) {
  const completed = f.wait(event => event.type === 'turn.completed'), consumed = f.wait(event => event.type === 'routing.updated');
  await session.send({ clientMessageId: 'refused', text: 'offline input' }); await consumed;
  f.fake.emit({ type: 'assistant', error, user_message_uuid: 'refused', message: { model: '<synthetic>', content: [{ type: 'text', text }] } });
  f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'refused', subtype: 'error_during_execution', is_error: true,
    result: text, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
  return completed;
}
const LIMITS = [['billing_error', 'Credit balance is too low', 'credits_required', 'credits_exhausted'],
  ['rate_limit', 'Too many requests', 'rate_limited', 'rate_limited'], ['spend_limit', 'enforced_spend_limit_reached', 'spend_limit', 'account_limit']];
const keyed = call => Object.hasOwn(call.options.env, 'ANTHROPIC_API_KEY');
// The fake takes an input a moment after the send is acknowledged.
const taken = async (f, count) => { for (let tries = 0; tries < 500 && f.fake.inputs.length < count; tries++) await new Promise(resolve => setTimeout(resolve, 10)); };

test('a saved key whose account cannot pay shows the reason once and the next message runs on the sign-in; a final rate limit stops its own card', { timeout: 20000 * timeoutScale }, async t => {
  for (const [error, text, code, reason] of LIMITS) {
    const terminalId = randomUUID(), f = fixture(t, { auto: false }), session = f.create('gui', { terminalId }); await session.start();
    const result = await refuse(f, session, error, text);
    assert.doesNotMatch(result.payload.message, /Credit balance|Too many requests|enforced_spend/);
    assert.equal(f.events.filter(event => event.type === 'error' && event.payload.code === code).length, 1);
    assert.equal(f.runtime.apiState('p').status, 'ready', 'no other session is stopped');
    if (reason === 'rate_limited') {
      assert.equal(f.runtime.route().billing, 'api');
      assert.equal(f.runtime.apiState('p', null, 'gui', terminalId).status, reason, 'a rate limit is the session’s own');
      await assert.rejects(session.send({ clientMessageId: 'later', text: 'must not reach CLI' }), { code: reason });
      assert.equal(f.fake.inputs.length, 1);
      continue;
    }
    // The key's limit is every project's, and it stops none: the session leaves the key and carries on.
    assert.equal(f.runtime.route().billing, 'subscription'); assert.equal(f.runtime.route().refusal.reason.code, `claude.${reason}`);
    assert.equal(f.runtime.apiState('p', null, 'gui', terminalId).status, 'ready');
    await session.send({ clientMessageId: 'later', text: 'goes on the sign-in' });
    assert.deepEqual(f.fake.calls.map(keyed), [true, false], 'a new query without the key');
    assert.equal(f.fake.calls[0].options.resume, undefined); assert.equal(typeof f.fake.calls[1].options.resume, 'string', 'that resumes the same conversation');
    await taken(f, 2); assert.equal(f.fake.inputs.length, 2);
    assert.deepEqual(f.events.filter(event => event.type === 'session.notice').map(event => event.payload), [{ code: 'sign_in_route', reason }], 'told once, with the reason');
    const other = f.create('gui'); await other.start(); await other.send({ clientMessageId: 'other', text: 'another session' });
    assert.equal(keyed(f.fake.calls.at(-1)), false, 'a new session takes the sign-in from its start');
  }
});

test('with no saved key a limit of the sign-in stops the affected request before more input and shows its reason', { timeout: 20000 * timeoutScale }, async t => {
  for (const [error, text, code, reason] of LIMITS) {
    const terminalId = randomUUID(), f = fixture(t, { auto: false }); f.runtime.credentials.clear();
    const session = f.create('gui', { terminalId }); await session.start();
    await refuse(f, session, error, text);
    assert.equal(f.runtime.apiState('p', null, 'gui', terminalId).status, reason);
    assert.equal(f.runtime.apiState('p').status, reason === 'rate_limited' ? 'ready' : reason, 'a rate limit is the session’s own; credits and account limits are the project’s');
    assert.equal(f.events.filter(event => event.type === 'error' && event.payload.code === code).length, 1);
    await assert.rejects(session.send({ clientMessageId: 'later', text: 'must not reach CLI' }), { code: reason });
    assert.equal(f.fake.inputs.length, 1); assert.equal(f.events.some(event => event.type === 'session.notice'), false);
  }
});

test('rate telemetry and a recovered CLI retry do not refuse a later input', { timeout: 15000 * timeoutScale }, async t => {
  const f = fixture(t, { auto: false }), session = f.create(); await session.start();
  const delivered = f.wait(event => event.type === 'routing.updated');
  await session.send({ clientMessageId: 'first', text: 'offline' }); await delivered;
  f.fake.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 100 } });
  f.fake.emit({ type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: 'retrying' }] } });
  const completed = f.wait(event => event.type === 'turn.completed');
  f.fake.emit({ type: 'result', uuid: randomUUID(), terminal_reason: 'completed', subtype: 'success', is_error: false, total_cost_usd: 0.1 });
  await completed; assert.equal(f.runtime.apiState('p').status, 'ready');
  assert.equal(f.events.some(event => event.type === 'error' && event.payload.code === 'rate_limited'), false);
  await session.send({ clientMessageId: 'second', text: 'continue' });
});

for (const model of ['fixture-next', 'default']) test(`the launch seat survives credential renewal after /model ${model} is refused`, { timeout: 15000 * timeoutScale }, async t => {
  const f = fixture(t), selected = [], original = f.fake.sdk.query;
  f.fake.sdk.query = spec => ({ ...original(spec), setModel: async value => { selected.push(value); } });
  const session = f.create('gui', { model: 'launch-model' }); await session.start();
  await assert.rejects(session.send({ clientMessageId: 'model', text: '/model ' + model }), { code: 'routing-owned' });
  assert.equal(f.fake.calls.length, 0);
  await f.send(session);
  const providerId = f.events.find(event => event.providerSessionId)?.providerSessionId;
  assert.ok(providerId);
  assert.equal(f.fake.calls[0].options.model, 'launch-model');
  f.runtime.credentials.save('sk-ant-offline-rotated-fixture');
  await f.send(session);
  assert.equal(f.fake.calls.length, 2);
  assert.equal(f.fake.calls[1].options.model, 'launch-model');
  assert.equal(f.fake.calls[1].options.resume, providerId);
  assert.deepEqual(selected, []);
});

test('resuming a Claude session keeps its launch seat after /model is refused', { timeout: 15000 * timeoutScale }, async t => {
  const f = fixture(t), selected = [], original = f.fake.sdk.query;
  f.fake.sdk.query = spec => ({ ...original(spec), setModel: async value => { selected.push(value); } });
  const model = 'launch-model', session = f.create('gui', { model });
  await session.start(); await f.send(session);
  const providerSessionId = f.events.find(event => event.providerSessionId)?.providerSessionId;
  assert.ok(providerSessionId);
  await session.close();
  const resumed = f.create('gui', { model, providerSessionId }); await resumed.resume();
  await assert.rejects(resumed.send({ clientMessageId: 'model', text: '/model unconfirmed' }), { code: 'routing-owned' });
  assert.equal(f.fake.calls.length, 1);
  await f.send(resumed);
  assert.equal(f.fake.calls[1].options.model, model);
  assert.equal(f.fake.calls[1].options.resume, providerSessionId);
  assert.deepEqual(selected, []);
});

test('an owner stop during provider retries does not become a provider refusal', { timeout: 15000 * timeoutScale }, async t => {
  const f = fixture(t, { auto: false }), session = f.create(); await session.start();
  const initialized = f.wait(event => event.type === 'routing.updated');
  await session.send({ clientMessageId: 'first', text: 'offline' }); await initialized;
  f.fake.emit({ type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: 'retrying' }] } });
  const done = f.wait(event => event.type === 'turn.completed');
  await session.interrupt(); const result = await done;
  assert.equal(result.payload.status, 'interrupted'); assert.equal(f.runtime.apiState('p').status, 'ready');
  assert.equal(f.events.some(event => event.type === 'error' && event.payload.code === 'rate_limited'), false);
});

test('startup provider codes select their safe message independently of provider text', () => {
  const { startupFailure, LIMIT_MESSAGES } = require('../electron/features/claude-sdk/identity.cjs');
  for (const code of ['credits_exhausted', 'rate_limited', 'account_limit']) {
    const failure = startupFailure({ code, message: 'untrusted provider words' });
    assert.equal(failure.code, code); assert.equal(failure.message, LIMIT_MESSAGES[code]); assert.equal(failure.beforeInput, true);
  }
});

test('each provider limit is told in one whole sentence chosen by its code', { timeout: 20000 * timeoutScale }, async t => {
  const words = {
    credits_required: '控制台余额不足，请到 Claude Console 的 Billing 充值。',
    rate_limited: 'API 请求达到速率限制，请稍后重试。',
    spend_limit: 'Claude 账号或组织的 API 用量已达上限，请检查控制台的用量限制。',
  };
  for (const [error, code] of [['billing_error', 'credits_required'], ['rate_limit', 'rate_limited'], ['spend_limit', 'spend_limit']]) {
    const f = fixture(t, { auto: false }), session = f.create('gui'); await session.start();
    const consumed = f.wait(event => event.type === 'routing.updated'), told = f.wait(event => event.type === 'error');
    await session.send({ clientMessageId: 'refused', text: 'offline input' }); await consumed;
    f.fake.emit({ type: 'assistant', error, user_message_uuid: 'refused', message: { model: '<synthetic>', content: [{ type: 'text', text: 'provider words' }] } });
    f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'refused', is_error: true, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
    const notice = await told;
    assert.deepEqual([notice.payload.code, notice.payload.message], [code, words[code]], code);
  }
});

test('a refusal stops only its own turn: a later automatic turn the provider accepts keeps the query and clears the refusal for the next message', { timeout: 15000 * timeoutScale }, async t => {
  const f = fixture(t, { auto: false }), session = f.create('gui', { terminalId: randomUUID() }); await session.start();
  const consumed = f.wait(event => event.type === 'routing.updated');
  await session.send({ clientMessageId: 'refused', text: 'offline input' }); await consumed;
  f.fake.emit({ type: 'system', subtype: 'task_started', task_id: 'background', run_id: 1, is_backgrounded: true });
  const refused = f.wait(event => event.type === 'turn.completed');
  f.fake.emit({ type: 'assistant', error: 'rate_limit', user_message_uuid: 'refused', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Too many requests' }] } });
  f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'refused', is_error: true, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
  assert.equal((await refused).payload.status, 'failed');
  // The background task ends and the CLI reports it in an automatic turn, which the provider accepts.
  const automatic = f.wait(event => event.type === 'turn.completed');
  f.fake.emit({ type: 'system', subtype: 'task_notification', task_id: 'background', run_id: 1 });
  f.fake.emit({ type: 'assistant', message: { model: 'fake-model', content: [{ type: 'text', text: 'The background task finished.' }] } });
  f.fake.emit({ type: 'result', uuid: randomUUID(), subtype: 'success', terminal_reason: 'completed', is_error: false, total_cost_usd: 0.1, usage: { input_tokens: 5, output_tokens: 3 } });
  assert.equal((await automatic).payload.status, 'completed');
  assert.equal(f.fake.closes.length, 0, 'the accepted turn is not cancelled for the earlier refusal');
  const delivered = f.wait(event => event.type === 'input.receipt' && event.payload.clientMessageId === 'next' && event.payload.status === 'delivered');
  assert.equal((await session.send({ clientMessageId: 'next', text: 'continue' })).status, 'queued'); await delivered;
  assert.equal(f.fake.calls.length, 1, 'the next message goes to the same query');
});

test('a transient rate limit cleared by a real model reply or non-limit terminal error never becomes a quota refusal', { timeout: 15000 * timeoutScale }, async t => {
  for (const replied of [true, false]) {
    const terminalId = randomUUID(), f = fixture(t, { auto: false }), session = f.create('gui', { terminalId });
    await session.start();
    const consumed = f.wait(event => event.type === 'routing.updated');
    await session.send({ clientMessageId: 'first', text: 'offline input' }); await consumed;
    f.fake.emit({ type: 'assistant', error: 'rate_limit', user_message_uuid: 'first', message: { model: '<synthetic>', content: [{ type: 'text', text: 'retrying' }] } });
    if (replied) {
      f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'first',
        message: { id: 'real-1', model: 'fake-model', content: [{ type: 'text', text: 'Real progress' }] } });
    }
    const completed = f.wait(event => event.type === 'turn.completed');
    f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'first', subtype: 'error_during_execution', is_error: true,
      terminal_reason: replied ? 'api_error' : 'prompt_too_long', total_cost_usd: 0.05, usage: { input_tokens: 10, output_tokens: 5 } });
    const outcome = await completed;
    assert.equal(outcome.payload.status, 'failed');
    assert.doesNotMatch(outcome.payload.message, /速率限制/);
    assert.equal(f.events.some(event => event.type === 'error' && event.payload.code === 'rate_limited'), false);
    assert.equal(f.runtime.apiState('p', null, 'gui', terminalId).status, 'ready');
    assert.equal(f.fake.closes.length, 0, 'unrelated error keeps the query open');
    assert.equal((await session.send({ clientMessageId: 'second', text: 'continue' })).status, 'queued');
  }
});

test('a single streamed retry char does not clear a rate-limit candidate and blocking_limit always triggers rate_limited', { timeout: 15000 * timeoutScale }, async t => {
  for (const recoveredFirst of [false, true]) {
    const terminalId = randomUUID(), f = fixture(t, { auto: false }), session = f.create('gui', { terminalId });
    await session.start();
    const consumed = f.wait(event => event.type === 'routing.updated');
    await session.send({ clientMessageId: 'first', text: 'offline input' }); await consumed;
    f.fake.emit({ type: 'assistant', error: 'rate_limit', user_message_uuid: 'first', message: { model: '<synthetic>', content: [{ type: 'text', text: 'retrying' }] } });
    if (recoveredFirst) {
      f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'first',
        message: { id: 'real-1', model: 'fake-model', content: [{ type: 'text', text: 'Real progress' }] } });
    } else {
      f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } } });
    }
    const completed = f.wait(event => event.type === 'turn.completed');
    f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'first', subtype: 'error_during_execution', is_error: true,
      terminal_reason: 'blocking_limit', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
    await completed;
    assert.equal(f.events.filter(event => event.type === 'error' && event.payload.code === 'rate_limited').length, 1);
    assert.equal(f.runtime.apiState('p', null, 'gui', terminalId).status, 'rate_limited');
    await assert.rejects(session.send({ clientMessageId: 'later', text: 'must not reach CLI' }), { code: 'rate_limited' });
  }
});

test('a synthetic non-limit assistant error does not clear a rate-limit candidate; only a genuine complete model reply clears it', { timeout: 15000 * timeoutScale }, async t => {
  for (const replied of [false, true]) {
    const terminalId = randomUUID(), f = fixture(t, { auto: false }), session = f.create('gui', { terminalId });
    await session.start();
    const consumed = f.wait(event => event.type === 'routing.updated');
    await session.send({ clientMessageId: 'first', text: 'offline input' }); await consumed;
    f.fake.emit({ type: 'assistant', error: 'rate_limit', user_message_uuid: 'first', message: { model: '<synthetic>', content: [{ type: 'text', text: 'retrying' }] } });
    f.fake.emit({ type: 'assistant', error: 'server_error', user_message_uuid: 'first', message: { model: '<synthetic>', content: [{ type: 'text', text: 'temporary error' }] } });
    if (replied) {
      f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: 'first',
        message: { id: 'real-after-err', model: 'fake-model', content: [{ type: 'text', text: 'Recovered reply' }] } });
    }
    const completed = f.wait(event => event.type === 'turn.completed');
    f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'first', subtype: 'error_during_execution', is_error: true,
      terminal_reason: 'api_error', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
    await completed;
    assert.equal(f.events.filter(event => event.type === 'error' && event.payload.code === 'rate_limited').length, replied ? 0 : 1);
    assert.equal(f.runtime.apiState('p', null, 'gui', terminalId).status, replied ? 'ready' : 'rate_limited');
    if (replied) assert.equal((await session.send({ clientMessageId: 'next', text: 'continue' })).status, 'queued');
    else await assert.rejects(session.send({ clientMessageId: 'next', text: 'blocked' }), { code: 'rate_limited' });
  }
});
