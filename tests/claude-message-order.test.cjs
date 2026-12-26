// Messages reach Claude Code in the order they were sent, whatever each one waits for, and a start that fails is told to all that waited for it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const INTERRUPTED = { status: 'rejected', reason: 'interrupted' };

// A session whose first turn is over and whose key has changed since: its next message needs a new CLI. `clock` makes the wait for the old one end at once.
async function renewing(t, { cli, clock = false } = {}) {
  const fake = fakeSdk({ cli, preflightSource: 'none', source: 'none', tokenSource: 'claude.ai' }), key = { version: 1 }, events = [], seen = [];
  const timers = { setTimeout: (fn, ms) => setTimeout(fn, clock && ms === 10000 ? 0 : ms), clearTimeout };
  const session = createClaudeSession({ owner: 'gui', kind: 'local', cwd: os.tmpdir(), runtimeSessionId: 'r', env: { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'agx-no-claude') } },
    event => events.push(event), { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath, credentials: { read: () => null }, timers,
      credentialVersion: () => key.version, observe: seen.push.bind(seen), usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  t.after(async () => { await fake.kill(); await session.close(); });
  const send = text => session.send({ clientMessageId: text, text, images: [] });
  await session.start();
  await send('one');
  await waitFor(() => session.snapshot().state === 'idle' && events.some(event => event.type === 'turn.completed'), 'the first turn ends');
  key.version++;
  return { fake, session, events, seen, send, received: () => fake.inputs.map(input => input.message.content) };
}

test('two messages sent while Claude restarts for a changed key arrive in the order sent', async t => {
  const f = await renewing(t);
  const sent = await Promise.all(['two', 'also', 'last'].map(f.send));
  assert.deepEqual(sent.map(({ status }) => status), ['queued', 'queued', 'queued']);
  await waitFor(() => f.received().length === 4, 'all are read');
  assert.deepEqual([f.received(), f.fake.calls.length], [['one', 'two', 'also', 'last'], 2]);
});

test('a message refused at once lets nothing overtake the one still waiting', async t => {
  const f = await renewing(t, { cli: 'stays' });
  const two = f.send('two');
  await assert.rejects(f.send(' '), /无效的消息/);
  const also = f.send('also');
  await f.fake.kill();
  await Promise.all([two, also]);
  await waitFor(() => f.received().length === 3, 'both are read');
  assert.deepEqual(f.received(), ['one', 'two', 'also']);
});

test('a stop or a close answers at once while messages wait in line, and none of them is sent afterwards', async t => {
  const f = await renewing(t, { cli: 'stays' });
  const waiting = [f.send('two'), f.send('also')];
  await waitFor(() => f.fake.closes.length, 'the old query is ended');
  await f.session.interrupt({ keepQueue: false });
  assert.equal(f.session.exited(), false, 'the stop did not wait for the old process');
  assert.deepEqual(await Promise.all(waiting), [INTERRUPTED, INTERRUPTED]);
  const last = Promise.allSettled([f.send('three'), f.send('four')]);
  await f.session.close();
  assert.deepEqual((await last).map(({ status }) => status), ['rejected', 'rejected']);
  await f.fake.kill();
  assert.deepEqual([f.received(), f.fake.calls.length], [['one'], 1]);
});

test('an old process that will not exit is told in a plain sentence, and the next message goes once it has gone', async t => {
  const f = await renewing(t, { cli: 'stays', clock: true }), sentence = '上一个 Claude Code 还没有退出，尚未发送消息。请稍后再发送一次。';
  const early = await Promise.allSettled([f.send('two'), f.send('also')]);
  assert.deepEqual(early.map(({ reason }) => [reason.code, reason.message]), [['process_stop_timeout', sentence], ['process_stop_timeout', sentence]]);
  const told = f.events.filter(event => event.type === 'error').map(({ payload }) => [payload.message, payload.retryable]);
  assert.deepEqual(told, [[sentence, true]], 'one start was tried for both, and it is told once');
  assert.deepEqual([f.session.snapshot().state, f.seen.some(({ kind }) => kind === 'failure'), f.fake.alive().length], ['idle', false, 1]);
  await f.fake.kill();
  assert.equal((await f.send('three')).status, 'queued');
  assert.deepEqual([f.fake.calls.length, f.fake.alive().length], [2, 1]);
});
