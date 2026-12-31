const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');

// ssh is a fake whose output and end each test plays; spawn is replaced before the module takes it.
let child;
childProcess.spawn = () => {
  child = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null, kill() {},
    stdin: { writable: true, write() {}, end() {}, on() {} }, stdout: new EventEmitter(), stderr: new EventEmitter() });
  return child;
};
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createTranslator } = require('../electron/app/window-host.cjs');

// What the terminal shows and the reason the pane keeps, after `play` ends a connection in that language.
function ended(language, play) {
  const settings = { language: 'zh' }, auth = { register: (id, host, cancel) => { auth.cancel = cancel; return {}; }, unregister() {}, hasPending: () => false };
  const connection = new RemoteConnection({ id: 'p', path: '/srv', ssh: { host: 'language' } }, { auth, sshPath: 'ssh', sessionKey: 'k',
    integrationDir: path.join(__dirname, '../integration'), ...(language && { translate: createTranslator(() => ({ settings })) }) });
  settings.language = language; // chosen after the connection opened: the language of the moment counts
  let shown = '';
  connection.onData(text => { shown += text; });
  play({ auth, connection });
  return { shown, error: connection.error };
}
const answer = message => child.stdout.emit('data', Buffer.from(`PGW1 ${JSON.stringify({ channel: 1, ...message })}\n`));

test('the line a lost connection writes into the terminal is in the interface language, its kept reason as written', () => {
  const lost = () => child.emit('close', 255), error = 'SSH 已断开（255），可重新连接。';
  assert.deepEqual(ended('en', lost), { shown: '\r\n[SSH] SSH disconnected (255); you can reconnect.\r\n', error });
  assert.deepEqual(ended('zh', lost), { shown: `\r\n[SSH] ${error}\r\n`, error });
  assert.deepEqual(ended(null, lost), { shown: `\r\n[SSH] ${error}\r\n`, error }, 'without a translator, as written');
  assert.equal(ended('en', () => child.emit('close', null)).shown, '\r\n[SSH] SSH disconnected (connection closed); you can reconnect.\r\n');
});

test('every other reason written there is translated too, and what SSH itself says stays as it is', () => {
  const plays = [({ auth }) => auth.cancel(), () => child.emit('error', new Error('spawn ENOENT')), () => answer({ type: 'ready', info: { root: 'x' } }),
    () => answer({ type: 'error' }), () => child.stdout.emit('data', Buffer.from('PGW1 {\n')), () => child.stdout.emit('data', Buffer.alloc(2 * 1024 * 1024 + 1, 97))];
  assert.deepEqual(plays.map(play => ended('en', play).shown.trim()), ['[SSH] SSH connection cancelled.', '[SSH] Could not start SSH: spawn ENOENT',
    '[SSH] Invalid remote folder.', '[SSH] The remote connection failed.', '[SSH] The remote connection returned invalid data.', '[SSH] The remote connection returned too much data.']);
  const refused = 'Permission denied (publickey).';
  assert.equal(ended('en', () => { child.stderr.emit('data', Buffer.from(`${refused}\n`)); child.emit('close', 255); }).shown, `${refused}\r\n\r\n[SSH] ${refused}\r\n`);
});
