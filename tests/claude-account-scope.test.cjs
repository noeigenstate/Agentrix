// The account Claude Code is signed in with, as an opaque name: what waits for a new query goes out on no other one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { readClaudeAccountCache } = require('../electron/features/agents/agent-usage.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };
const MOVED = '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。';

// A session whose first message runs. `key`: the saved key it starts with. Claude Code's own record of its sign-in is `signIn`'s.
async function running(t, { key = null, ...options } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-account-')), events = [], env = { PATH: '', CLAUDE_CONFIG_DIR: home };
  const fake = fakeSdk({ auto: false }), { query } = fake.sdk;
  let starting = () => {}, seat = null;
  // What a park asks of the CLI, and what a model change does: it waits for `seat`.
  const controls = { async mcpServerStatus() { return []; }, async setModel() { await seat; }, async applyFlagSettings() {} };
  const heard = async function* (messages) { for await (const message of messages) yield message.subtype === 'init' ? { ...message, mcp_servers: [] } : message; };
  fake.sdk.query = input => ({ ...query(input), ...controls, async initializationResult() {
    if (fake.calls.length > 1) await starting();
    return { account: input.options.env.ANTHROPIC_API_KEY ? { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } : { apiKeySource: 'none', tokenSource: 'claude.ai' } };
  } });
  const { query: opened } = fake.sdk;
  fake.sdk.query = input => { const live = opened(input); return { ...live, [Symbol.asyncIterator]: () => heard(live) }; };
  const signIn = name => fs.writeFileSync(path.join(home, '.claude.json'), name === null ? '{' : JSON.stringify({ oauthAccount: {
    accountUuid: `uuid-${name}`, organizationUuid: `org-${name}`, emailAddress: `${name}@example.test`, billingType: 'stripe_subscription' } }));
  signIn('first');
  const runtime = createClaudeRuntime({ directory: path.join(home, 'data'), safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'offline-only', ...options });
  if (key) runtime.credentials.save(key);
  t.after(async () => { await runtime.close(); await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
  const session = runtime.create({ owner: 'gui', agent: 'claude', cwd: home, env, projectId: 'p', terminalId: randomUUID(), runtimeSessionId: randomUUID() },
    event => events.push(event));
  const last = id => events.findLast(event => event.type === 'input.receipt' && event.payload.clientMessageId === id).payload;
  const send = id => session.send({ clientMessageId: id, text: id });
  await session.start(); await send('one');
  await waitFor(() => fake.inputs.length === 1, 'the first message is taken');
  return { fake, runtime, session, events, env, signIn, send, last, whenStarting: value => { starting = value; }, holdSeat: value => { seat = value; },
    named: async () => (await readClaudeAccountCache(env)).connection.scopeId,
    end: () => fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuids: ['one'], subtype: 'success', terminal_reason: 'completed',
      queued_turn_count: 0, total_cost_usd: 0, modelUsage: {} }) };
}

for (const [name, status, change] of [
  ['comes back when another account signs in', 'rejected', f => f.signIn('second')],
  ['comes back when another account signs in as its new query starts', 'rejected', f => f.whenStarting(() => f.signIn('second'))],
  ['goes on when the same account is still signed in', 'delivered', f => f.signIn('first')],
  ['goes on, as before, when the account cannot be read', 'delivered', f => f.signIn(null)],
]) test(`a message that waits in a Claude session ${name}`, async t => {
  const f = await running(t, { key: 'sk-ant-offline-account-not-real' });
  f.runtime.credentials.clear();
  await f.send('two');
  // The account it was sent under is read by the time the owner can sign in elsewhere.
  await f.session.accountScope?.();
  change(f); f.end();
  await waitFor(() => f.last('two').status === status, 'the waiting message is settled');
  assert.equal(f.fake.inputs.length, status === 'rejected' ? 1 : 2);
  if (status === 'rejected') assert.equal(f.last('two').reason, MOVED);
});

test('a sign-in record that never comes back holds no message: it counts as unknown once its time is over', async t => {
  let hangs = false;
  const over = [], f = await running(t, { key: KEY, readAccount: async env => hangs ? new Promise(() => {}) : readClaudeAccountCache(env),
    timers: { clearTimeout, setTimeout: (run, ms) => hangs && ms === 2000 ? void over.push(run) : setTimeout(run, ms) } });
  hangs = true;
  f.runtime.credentials.clear();
  await f.send('two'); f.end();
  await waitFor(() => { over.splice(0).forEach(run => run()); return f.last('two').status === 'delivered'; }, 'the waiting message goes out');
  assert.equal(f.fake.inputs.length, 2);
});

// What a message sent to a session at rest can wait for before Claude Code takes it, here until `opened`.
const WAKE = 'for a parked session to wake', NEW_KEY = 'for the query of a changed key', KEY = 'sk-ant-offline-account-not-real';
const WAITS = {
  [WAKE]: async (f, opened) => { assert.equal(await f.session.park(), true); f.whenStarting(() => opened); },
  'for a model change': async (f, opened) => { f.holdSeat(opened); void f.session.applyRouting({ model: 'model-b', effort: 'high', fast: false }); },
  [NEW_KEY]: async (f, opened) => { f.runtime.credentials.clear(); f.whenStarting(() => opened); },
};
async function waiting(t, wait, message = {}) {
  const f = await running(t, { key: wait === NEW_KEY ? KEY : null }), gate = Promise.withResolvers();
  f.end();
  await waitFor(() => f.session.parkable().ok, 'the first turn ends');
  await WAITS[wait](f, gate.promise);
  const two = f.session.send({ clientMessageId: 'two', text: 'two', ...message });
  await f.session.accountScope();
  return { ...f, two, open: gate.resolve, taken: () => f.fake.inputs.map(input => input.uuid) };
}
for (const wait of Object.keys(WAITS)) test(`a message that waits ${wait} goes out on no other account, and the next one goes`, async t => {
  const f = await waiting(t, wait);
  f.signIn('second'); f.open();
  assert.deepEqual([await f.two, f.last('two').reason], [{ status: 'rejected', reason: MOVED }, MOVED]);
  await f.send('three');
  await waitFor(() => f.taken().length === 2, 'the next message is taken');
  assert.deepEqual(f.taken(), ['one', 'three']);
});

test('a message that waits for a wake comes back when a saved key pays by then', async t => {
  const f = await waiting(t, WAKE);
  f.runtime.credentials.save(KEY); f.open();
  assert.deepEqual([await f.two, f.taken()], [{ status: 'rejected', reason: MOVED }, ['one']]);
});

for (const [name, change, message] of [
  ['when the same account is still signed in', f => f.signIn('first')],
  ['when the account cannot be read', f => f.signIn(null)],
  ['when it is a notice of the host', f => f.signIn('second'), { internal: true }],
]) test(`what waits for a wake goes on ${name}`, async t => {
  const f = await waiting(t, WAKE, message);
  change(f); f.open();
  assert.equal((await f.two).status, 'queued');
  await waitFor(() => f.taken().length === 2, 'it is taken');
  assert.deepEqual(f.taken(), ['one', 'two']);
});

test('the account is read anew each time, opaque, and named only where the sign-in pays', async t => {
  const f = await running(t), first = await f.session.accountScope();
  assert.match(first, /^[a-f\d]{64}$/);
  assert.equal(first, await f.named(), 'the name the quota readings carry');
  f.signIn('second');
  const second = await f.session.accountScope();
  assert.deepEqual([second === first, second === await f.named()], [false, true]);
  f.signIn(null);
  assert.equal(await f.session.accountScope(), null);
  f.signIn('first'); f.runtime.credentials.save('sk-ant-offline-account-not-real');
  assert.equal(await f.session.accountScope(), null, 'the saved key pays');
});

test('a session’s limits name their account, which reaches the usage the router holds, and nothing personal goes along', async t => {
  const f = await running(t), rate = resetsAt => f.fake.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt } });
  const told = () => f.events.filter(event => event.type === 'limits.updated').map(event => event.payload), at = Math.floor(Date.now() / 1000) + 3600;
  await f.session.accountScope(); rate(at);
  await waitFor(() => told().length === 1, 'the limits are told');
  assert.equal(told()[0].accountScopeId, await f.named());
  f.signIn('second'); await f.send('two'); await f.session.accountScope();
  f.fake.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.1, resetsAt: at } });
  await waitFor(() => told().length === 2, 'the next limits are told');
  assert.deepEqual([told()[1].accountScopeId, Object.keys(told()[1].limitsById)], [await f.named(), ['seven_day']], 'no window of the earlier account is kept');
  assert.doesNotMatch(JSON.stringify(f.events), /example\.test|uuid-|org-/);

  let emit, bound;
  const idle = () => ({ state: 'idle' }), activity = () => ({ known: true, count: 0 });
  const runtime = { start: async () => ({ providerSessionId: 'c' }), close: async () => {}, snapshot: idle, status: idle, activity };
  const router = createRouter({ codex: {}, claude: { facts: () => [], usage: { summary: () => ({}) },
    create: (_spec, publish) => { emit = publish; return runtime; } },
    settings: { get: () => ({}) }, resolveSpec: (id, { agent }) => (bound = { agent, owner: 'gui', cwd: os.tmpdir(), env: {}, projectId: 'p', terminalId: id }),
    saveSession() {}, emit() {}, terminal() { assert.fail('no terminal'); } });
  t.after(() => router.close());
  bound = { ...bound, ...await router.start('t', { agent: 'claude' }) };
  emit({ ...f.events.findLast(event => event.type === 'limits.updated'), terminalId: 't', projectId: 'p', runtimeSessionId: bound.runtimeSessionId });
  assert.equal(router.usage({}, 'p').agents.claude.limits.accountScopeId, await f.named());
});
