const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { temporary, session } = require('./helpers/agy-runtime.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387', MINUTE = 60_000;

// An owner's session on a scripted agy, on the test's clock, with one prompt written.
async function working(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const child = Object.assign(new EventEmitter(), { pid: 1000, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null }), written = [];
  const say = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const replies = { initialize: { protocolVersion: 1 }, 'session/new': { sessionId: SESSION, configOptions: [] } };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const message of bytes.toString().trim().split('\n').map(JSON.parse)) {
      written.push(message);
      if (replies[message.method]) say({ id: message.id, result: replies[message.method] });
    }
    done();
  } });
  const dir = await temporary(t);
  const { runtime, events } = session(dir, { owner: 'gui', permissions: 'ask', geminiDir: dir }, { resolveExecutable: () => 'agy', spawnProcess: () => child, stopChild: async () => {} });
  t.after(() => runtime.close());
  await runtime.start();
  const running = events.wait(event => event.type === 'input.receipt' && event.payload.status === 'delivered');
  await runtime.send({ text: 'work', clientMessageId: 'work' });
  await running;
  // What agy says reaches the session when its line is read.
  const told = async (type, message) => { const event = events.wait(event => event.type === type); say(message); await event; };
  return { runtime, written, told, update: (type, update) => told(type, { method: 'session/update', params: { sessionId: SESSION, update } }),
    // A minute at a time: the mocked clock starts a renewed timer only on its next tick.
    tick: async ms => { for (let at = 0; at < ms; at += MINUTE) { t.mock.timers.tick(MINUTE); for (let i = 0; i < 20; i++) await null; } }, reason: () => events.all.find(event => event.payload.state === 'disconnected')?.payload.reason };
}

test('an approval the owner has not answered keeps the turn for as long as it takes, and silence counts again after the answer', async t => {
  const { runtime, written, told, update, tick, reason } = await working(t);
  await update('item.upsert', { sessionUpdate: 'tool_call', toolCallId: 'c', name: 'run_command', status: 'pending' });
  await told('request.opened', { id: 'ask', method: 'session/request_permission', params: { sessionId: SESSION, options: [{ optionId: 'yes', kind: 'allow_once' }],
    toolCall: { toolCallId: 'c', name: 'run_command', rawInput: { CommandLine: 'npm run build' } } } });
  await tick(10 * MINUTE);
  for (let hour = 0; hour < 5; hour++) await tick(60 * MINUTE);
  assert.deepEqual([reason(), runtime.snapshot().state], [undefined, 'waiting']);
  runtime.answer(runtime.snapshot().requests[0].requestId, { decision: 'allow' });
  assert.equal(written.at(-1).result.outcome.optionId, 'yes');
  // The allowed command may be silent as long as any other.
  await update('item.upsert', { sessionUpdate: 'tool_call_update', toolCallId: 'c', name: 'run_command', status: 'in_progress' });
  await tick(10 * MINUTE);
  await tick(30 * MINUTE);
  assert.equal(reason(), undefined);
  await update('item.upsert', { sessionUpdate: 'tool_call_update', toolCallId: 'c', name: 'run_command', status: 'completed' });
  await tick(10 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});

test('a silent command late in a long turn is waited for as long as one at its start', async t => {
  const { update, tick, reason } = await working(t);
  for (let i = 0; i < 26; i++) { await tick(5 * MINUTE); await update('item.delta', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } }); }
  await update('item.upsert', { sessionUpdate: 'tool_call', toolCallId: 'c', name: 'run_command', status: 'in_progress' });
  await tick(10 * MINUTE);
  await tick(60 * MINUTE);
  assert.equal(reason(), undefined);
  await tick(70 * MINUTE);
  assert.equal(reason(), 'rpc_timeout');
});
