const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');

// Each ssh process a link starts is a fake that records its kill; spawn is replaced before the module takes it.
const spawned = [];
childProcess.spawn = () => {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kills: 0,
    stdin: { writable: true, write() {}, end() {}, on() {} }, stdout: new EventEmitter(), stderr: new EventEmitter() });
  child.kill = () => { child.kills++; child.signalCode = 'SIGTERM'; child.emit('close', null); return true; };
  spawned.push(child);
  return child;
};
const { RemoteConnection, closeAllLinks } = require('../electron/remote-connection.cjs');

const auth = { register: () => ({}), unregister() {}, hasPending: () => false };
const connect = host => {
  const connection = new RemoteConnection({ id: host, path: '/srv', ssh: { host } },
    { auth, sshPath: 'ssh', integrationDir: path.join(__dirname, '../integration'), sessionKey: 'k' });
  clearInterval(connection.connectTimer);
  return connection;
};

test('closeAllLinks without force closes the links and leaves their ssh processes their second to exit', () => {
  spawned.length = 0;
  connect('quiet-a');
  assert.equal(closeAllLinks(), 0);
  assert.deepEqual(spawned.map(child => child.kills), [0]);
  spawned[0].kill();
});

test('closeAllLinks with force ends at once every ssh process still running, a closed link’s included', () => {
  spawned.length = 0;
  connect('force-a'); connect('force-b'); connect('force-c');
  connect('force-a').link.close(); // already closed: its process still has its second to go
  spawned[2].exitCode = 0; spawned[2].emit('close', 0); // exited on its own
  assert.equal(closeAllLinks({ force: true }), 2);
  assert.deepEqual(spawned.map(child => child.kills), [1, 1, 0]);
  assert.equal(closeAllLinks({ force: true }), 0);
});
