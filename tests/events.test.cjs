const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { createEventServer } = require('../electron/events.cjs');

function send(address, chunks) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(address);
    socket.on('connect', () => { for (const chunk of chunks) socket.write(chunk); });
    socket.on('close', resolve);
    socket.on('error', reject);
  });
}
test('completion transport accepts fragmented UTF-8 JSON and isolates malformed clients', async t => {
  const events = [];
  const server = await createEventServer(event => events.push(event));
  t.after(() => server.close());
  await send(server.address, ['{invalid}\n']);
  await send(server.address, ['{}\n']);
  await send(server.address, ['{"projectId":"中文",', '"sessionKey":"test-key","type":"turn-complete","eventId":"one"}\n']);
  assert.equal(events.length, 1);
  assert.equal(events[0].projectId, '中文');
});

// A sender is silent while it is busy, for example a role's helper reading its project right after it connected.
test('a sender that writes only after a long silence is heard, and one that never closes is let go once it was heard', async t => {
  const limits = [], seen = [], createServer = net.createServer;
  let accepted;
  t.mock.method(net, 'createServer', (...args) => { const server = createServer(...args); accepted = once(server, 'connection'); return server; });
  // Every limit the app sets on a silence runs out exactly when the test says.
  t.mock.method(net.Socket.prototype, 'setTimeout', function (_ms, expired) { if (expired) limits.push(expired); return this; });
  const server = await createEventServer(event => seen.push(event.type));
  t.after(() => server.close());
  const socket = net.connect({ path: server.address, allowHalfOpen: true });
  t.after(() => socket.destroy());
  const [[peer]] = await Promise.all([accepted, once(socket, 'connect')]);
  for (const expired of limits.splice(0)) expired();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.write('{"projectId":"fixture","sessionKey":"key","type":"dispatch-declared"}\n', error => error ? reject(error) : resolve());
  });
  await once(socket.resume(), 'end');
  assert.deepEqual(seen, ['dispatch-declared']);
  assert.equal(limits.length, 1, 'a connection that was heard has a limit');
  limits[0]();
  assert.equal(peer.destroyed, true, 'a sender that never closes does not hold the pipe');
});

test('the local pipe drops unknown event versions before dispatch and the Bash helper sends only prompt reports', async t => {
  const seen = [];
  const server = await createEventServer(value => seen.push(value));
  t.after(() => server.close());
  const event = { type: 'shell-prompt', projectId: 'fixture', sessionKey: 'fixture-key', sequence: 1 };
  for (const frame of [{ ...event, v: 2 }, { ...event, v: 0 }, event]) {
    await send(server.address, [JSON.stringify(frame) + '\n']);
  }
  assert.deepEqual(seen, [event]);
  const helper = path.join(__dirname, '../integration/agent-event.cjs');
  const run = args => promisify(execFile)(process.execPath, [helper, 'shell-event', ...args], { windowsHide: true, timeout: 5000 });
  await run(['future_field=ignored', 'v=1', 'sequence=2', 'type=shell-prompt', `socket=${server.address}`,
    'projectId=fixture', 'sessionKey=fixture-key', 'codexAvailable=true', 'cwd=/tmp/a=b']);
  await run(['v=1', 'sequence=3', 'type=agent-started', `socket=${server.address}`, 'projectId=fixture', 'sessionKey=fixture-key', 'agent=claude']);
  assert.deepEqual(seen.slice(1).map(({ v, type, sequence, codexAvailable, cwd }) => [v, type, sequence, codexAvailable, cwd]), [
    [1, 'shell-prompt', 2, true, '/tmp/a=b'],
  ], 'a CLI typed in the shell is not reported');
});
