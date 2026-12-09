// Provider limits on the one Claude path. On Claude Code's own sign-in (no saved key) a refusal stops the request before
// more input and says why, and the hold belongs to whoever the provider meant (the account, or one session for a final
// rate limit). A saved key that is refused or cannot pay stops nothing: sessions go on with the sign-in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');
function fixture(t, { owner = 'gui', key = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-quota-')), fake = fakeSdk({ auto: false });
  let clock = 1000000;
  // The runtime's clock and timers are one injected pair: time() moves the clock and runs every timer it reaches.
  const due = new Set(), timers = { setTimeout: (run, delay) => { const task = { run, at: clock + delay }; due.add(task); return task; }, clearTimeout: task => due.delete(task) };
  const events = [], config = { monthlyBudgetUsd: 10 };
  const runtime = createClaudeRuntime({ directory, now: () => clock, timers, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'fake-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  if (key) runtime.credentials.save('sk-ant-fake-offline-quota');
  const router = createRouter({ claude: runtime, codex: {}, settings: { get: () => config }, resolveSpec: id => ({ terminalId: id, projectId: 'p', owner,
    agent: 'claude', cwd: directory, env: { PATH: '', HOME: directory, USERPROFILE: directory } }), emit: event => events.push(event) });
  t.after(async () => { await router.close(); await runtime.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  async function refuse({ error = 'billing_error', text = 'Credit balance is too low' } = {}) {
    const started = await router.start('t', { agent: 'claude' });
    await router.send('t', started.runtimeSessionId, { clientMessageId: 'refused', text: 'Keep this exact input' }); await waitFor(() => fake.inputs.length === 1, 'quota input');
    fake.emit({ type: 'assistant', user_message_uuid: 'refused', error, message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text }] } });
    fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'refused', subtype: 'success', terminal_reason: 'api_error', is_error: true,
      total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, result: text });
    // A turn a saved key refused is carried on at once, so the session may be at work again by the time this looks.
    await waitFor(() => router.snapshot('t')?.state === 'idle' || fake.inputs.length > 1, 'provider refusal');
    return started;
  }
  return { directory, runtime, router, fake, events, refuse, time: ms => { clock += ms; for (const task of [...due].filter(task => task.at <= clock)) { due.delete(task); task.run(); } } };
}

test('provider limits stop the session before more input and keep the console action', async t => {
  for (const rate of [false, true]) {
    const f = fixture(t);
    await f.refuse(rate ? { error: 'rate_limit', text: 'Too many requests' } : {});
    assert.equal(f.router.snapshot('t').state, 'idle');
    if (!rate) assert.equal(f.events.findLast(event => event.type === 'limits.updated').payload.notice.action, 'check-console');
    await assert.rejects(f.router.send('t', f.router.snapshot('t').runtimeSessionId, { clientMessageId: 'blocked', text: 'not sent' }));
    assert.equal(f.fake.inputs.length, 1, 'nothing more reaches the API');
  }
});

test('quota availability belongs to the sign-in and is sticky; only one new session can claim a ten-minute trial', async t => {
  const f = fixture(t); await f.refuse();
  assert.equal(f.runtime.apiState('other').status, 'credits_exhausted', 'credits belong to the account: every project shares them');
  assert.equal(f.runtime.apiState('p', null, 'dispatch').status, 'ready', 'an owner refusal cannot stop a worker');
  f.time(599999); assert.equal(f.runtime.claimApiRetry('p'), null);
  f.time(1); const token = f.runtime.claimApiRetry('p'); assert.equal(typeof token, 'string');
  assert.equal(f.runtime.claimApiRetry('p'), null); assert.equal(f.runtime.apiState('p').status, 'credits_exhausted');
  assert.equal(f.runtime.apiState('p', token).status, 'ready');
  const trial = f.runtime.create({ owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 'trial', runtimeSessionId: 'trial', apiTrial: token,
    cwd: f.directory, env: { PATH: '' } }, () => {});
  await trial.start(); await trial.send({ clientMessageId: 'trial-input', text: 'Retry once' }); await waitFor(() => f.fake.inputs.length === 2, 'trial input');
  assert.equal(f.runtime.apiState('p').status, 'credits_exhausted', 'identity preflight alone cannot clear a credit refusal');
  f.runtime.resetAvailability(); assert.equal(f.runtime.apiState('p').status, 'ready');
});

test('workers keep their own billing failure: an owner hold never stops them', async t => {
  const f = fixture(t, { owner: 'dispatch' }); await f.refuse();
  assert.equal(f.runtime.apiState('p').status, 'ready');
});

test('only a newly opened owner session can spend the bounded API trial; another new session is refused', async t => {
  const f = fixture(t); await f.refuse();
  f.time(600000);
  await f.router.start('new-trial', { agent: 'claude' });
  assert.equal(f.router.snapshot('new-trial').events.findLast(event => event.type === 'path.changed').payload.selected, 'api');
  await assert.rejects(f.router.start('new-refused', { agent: 'claude' }));
});

test('an explicit turn in an idle retained query observes settings invalidation and can record a fresh refusal', async t => {
  const f = fixture(t); const started = await f.refuse();
  f.runtime.resetAvailability(); assert.equal(f.runtime.apiState('p').status, 'ready');
  await f.router.send('t', started.runtimeSessionId, { clientMessageId: 'fresh-turn', text: 'An explicit fresh turn' });
  await waitFor(() => f.fake.inputs.length === 2, 'renewed query input');
  f.fake.emit({ type: 'assistant', user_message_uuid: 'fresh-turn', error: 'billing_error', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Credit balance is too low' }] } });
  f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'fresh-turn', is_error: true, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }); await waitFor(() => f.runtime.apiState('p').status === 'credits_exhausted', 'fresh refusal');
  assert.equal(f.runtime.apiState('p').status, 'credits_exhausted');
});

const keyed = call => Object.hasOwn(call.options.env, 'ANTHROPIC_API_KEY');
const notices = f => f.events.filter(event => event.type === 'session.notice').map(event => event.payload);

// The turn Agentrix started by itself to carry the refused one on: its word is no message of the owner's.
function carried(f) {
  const input = f.fake.inputs[1], turn = f.events.findLast(event => event.type === 'turn.started');
  assert.equal(JSON.stringify(input).includes('继续'), true); assert.equal(turn.payload.origin, 'automatic');
  assert.deepEqual(f.fake.calls.map(keyed), [true, false], 'a new query without the key'); assert.equal(typeof f.fake.calls[1].options.resume, 'string', 'of the same conversation');
}

test('a saved key whose account cannot pay stops no session: the refused turn is carried on with the sign-in, in the same conversation', async t => {
  const f = fixture(t, { key: true }), started = await f.refuse();
  await waitFor(() => f.fake.inputs.length === 2, 'the turn carried on');
  assert.equal(f.events.findLast(event => event.type === 'limits.updated' && event.payload.notice).payload.notice.action, 'check-console', 'the refused turn says what to do about the key');
  assert.equal(f.runtime.route().billing, 'subscription');
  for (const project of ['p', 'elsewhere']) assert.equal(f.runtime.apiState(project).status, 'ready');
  carried(f);
  assert.deepEqual(notices(f), [{ code: 'sign_in_route', reason: 'credits_exhausted' }]);
  // Carried on once. A turn is carried on as its session falls idle, so the carried turn ends here and the session is idle again:
  // a second 继续 would be sent at that moment, ahead of the owner's next message, which is the next thing the API takes.
  const uuid = f.fake.inputs[1].uuid, ended = () => f.events.filter(event => event.type === 'turn.completed').length;
  const before = ended();
  f.fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: uuid, message: { id: randomUUID(), content: [{ type: 'text', text: 'carried on' }] } });
  f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: uuid, user_message_uuids: [uuid], subtype: 'success', terminal_reason: 'completed',
    queued_turn_count: 0, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
  await waitFor(() => ended() === before + 1 && f.router.snapshot('t').state === 'idle', 'the carried turn’s end');
  await f.router.send('t', started.runtimeSessionId, { clientMessageId: 'next', text: 'The owner’s next message' });
  await waitFor(() => f.fake.inputs.length === 3, 'the owner’s next message');
  assert.deepEqual(f.fake.inputs.map(input => input.uuid), ['refused', uuid, 'next'], 'carried on once');
  assert.equal(f.events.filter(event => event.type === 'turn.started' && event.payload.origin === 'automatic').length, 1);
});

test('a key revoked mid-session does not stop the session: the turn says so and is carried on with the sign-in', async t => {
  const f = fixture(t, { key: true }), started = await f.router.start('t', { agent: 'claude' });
  await f.router.send('t', started.runtimeSessionId, { clientMessageId: 'first', text: 'Before the key was revoked' }); await waitFor(() => f.fake.inputs.length === 1, 'first input');
  f.fake.emit({ type: 'assistant', user_message_uuid: 'first', error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] } });
  f.fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuid: 'first', subtype: 'success', is_error: true, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
  await waitFor(() => f.fake.inputs.length === 2, 'the turn carried on');
  assert.equal(f.runtime.apiState('p').status, 'ready'); assert.equal(f.runtime.route().refusal.reason.code, 'claude.invalid_key');
  assert.equal(f.events.some(event => event.type === 'limits.updated' && event.payload.source === 'invalid_key'), true);
  carried(f);
  assert.deepEqual(notices(f), [{ code: 'sign_in_route', reason: 'invalid_key' }]);
  assert.equal((await f.router.send('t', started.runtimeSessionId, { clientMessageId: 'second', text: 'After the key was revoked' })).status, 'queued');
  await waitFor(() => f.fake.inputs.length === 3, 'the owner’s next message');
  assert.equal(f.fake.calls.length, 2, 'on the same query: the key is not offered again');
});

test('a final rate limit stops only the session that received it; another owner session in the project keeps the API', async t => {
  const f = fixture(t), other = await f.router.start('other', { agent: 'claude' });
  await f.refuse({ error: 'rate_limit', text: 'Too many requests' });
  assert.equal(f.runtime.apiState('p').status, 'ready', 'a new session in the project takes the API');
  const receipt = await f.router.send('other', other.runtimeSessionId, { clientMessageId: 'other-input', text: 'Still on the API' });
  assert.equal(receipt.status, 'queued'); await waitFor(() => f.fake.inputs.some(input => input.uuid === 'other-input'), 'other session input');
});

for (const [kind, refusal] of [['credits', {}], ['account limits', { error: 'spend_limit', text: 'enforced_spend_limit_reached' }]]) {
  test(`${kind} belong to the account: every project meets the sign-in's, and every project leaves a saved key for the sign-in`, async t => {
    const f = fixture(t); await f.refuse(refusal);
    for (const project of ['p', 'elsewhere']) assert.equal(f.runtime.apiState(project).status, kind === 'credits' ? 'credits_exhausted' : 'account_limit');
    const saved = fixture(t, { key: true }); await saved.refuse(refusal);
    for (const project of ['p', 'elsewhere']) assert.equal(saved.runtime.apiState(project).status, 'ready');
    assert.equal(saved.runtime.route().billing, 'subscription');
  });
}
