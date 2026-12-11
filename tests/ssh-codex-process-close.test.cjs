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
