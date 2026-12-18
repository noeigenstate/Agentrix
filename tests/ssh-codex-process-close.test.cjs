const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRemoteCodexProcess } = require('../electron/features/ssh/codex-process.cjs');

// A channel the pane closed: the process opened, then every later request is refused.
function closedChannel() {
  const connection = { link: null, events: new EventEmitter(), closes: 0, close() { connection.closes++; } };
  connection.request = async op => { if (op === 'codex-open') return {}; throw new Error('connection_closed'); };
  return connection;
}

test('an SSH Codex process stopped before its reader is attached ends its input without an unhandled error', async () => {
  const connection = closedChannel(), child = createRemoteCodexProcess(connection);
  // The pane closes between the start's return and the RPC that reads the process: stopProcess ends input, then disposes.
  // Nothing here listens to the input's errors, so a refused end without the process's own listener is an uncaught error.
  const ended = new Promise(resolve => child.stdin.once('close', resolve));
  child.stdin.end();
  child.dispose();
  await ended;
  assert.equal(child.stdin.errored?.message, 'connection_closed');
  assert.equal(connection.closes, 1);
});

test('a malformed worker chunk ends only its process and late bytes stay discarded', async () => {
  const events = new EventEmitter(), calls = [];
  const channel = { events, request: async (op, { processId }) => { calls.push([op, processId]); } };
  const send = (processId, data) => events.emit('codex-process', { type: 'codex-data', processId, stream: 'stdout', data });
  const sibling = createRemoteCodexProcess(channel), id = calls[0][1];
  for (const data of [null, 'Y!Q==', Buffer.alloc(32769).toString('base64')]) {
    const child = createRemoteCodexProcess(channel), target = calls.at(-1)[1];
    send(target, data);
    send(target, 'YQ==');
    await child.opened;
    assert.deepEqual([child.exitCode, child.stdout.read(), calls.at(-1)], [255, null, ['codex-close', target]]);
  }
  send(id, Buffer.alloc(32768).toString('base64'));
  assert.deepEqual([sibling.exitCode, sibling.stdout.read().length], [null, 32768]);
  events.emit('exit');
});

test('disconnect during startup ends the old process once even when the request rejects after reconnect', async () => {
  const events = new EventEmitter(), start = Promise.withResolvers(), seen = [];
  const child = createRemoteCodexProcess({ events, request: () => start.promise });
  child.on('error', () => seen.push('error')).on('close', code => seen.push(code));
  events.emit('exit');
  const next = createRemoteCodexProcess({ events, request: async () => ({ started: true }) });
  start.reject(new Error('disconnected'));
  await assert.rejects(child.opened, /disconnected/);
  assert.deepEqual([seen, next.exitCode], [[255], null]);
  events.emit('exit');
});
