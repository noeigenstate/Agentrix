const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');

test('a page that already recovered cancels its scheduled reload without spending a recovery attempt', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  let reloads = 0;
  const window = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false, reload: () => reloads++ });
  registerWindowLifecycle({ window, getSettings: () => ({}), isQuitting: () => false });
  const crash = () => window.webContents.emit('render-process-gone', null, { reason: 'crashed' });
  crash();
  window.webContents.emit('did-navigate');
  t.mock.timers.tick(250);
  assert.equal(reloads, 0);
  crash();
  t.mock.timers.tick(250);
  assert.equal(reloads, 1);
});

test('what a page died of stays in the diagnostic log, a page closed on purpose does not', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  const lines = [], window = Object.assign(new EventEmitter(), { webContents: new EventEmitter(), isDestroyed: () => false, reload() {} });
  registerWindowLifecycle({ window, getSettings: () => ({}), isQuitting: () => false, log: line => lines.push(line) });
  for (const details of [{ reason: 'oom', exitCode: -536870904 }, { reason: 'clean-exit', exitCode: 0 }]) window.webContents.emit('render-process-gone', null, details);
  assert.deepEqual(lines, [{ event: 'page_gone', reason: 'oom', exitCode: -536870904 }]);
});

test('a hung native session leaves time to flush the conversation journal before quit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = Promise.withResolvers(), quit = Promise.withResolvers(), steps = [];
  const app = Object.assign(new EventEmitter(), { quit() { steps.push('quit'); quit.resolve(); } });
  registerQuit({ app, platform: 'win32', sessions: new Map(), quitTimeout: 5000,
    nativeSessions: { close: () => new Promise(() => {}) }, flushRestore: saved.resolve, flushRooms: () => steps.push('rooms'),
    report: error => assert.match(error.message, /Timed out/), cleanupAskpass() {}, disposeDispatchInbox() {}, dashboard: { waitForQuit() {} },
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} } });
  app.emit('before-quit', { preventDefault() {} });
  t.mock.timers.tick(3450);
  await saved.promise;
  t.mock.timers.tick(1550);
  await quit.promise;
  assert.deepEqual(steps, ['rooms', 'quit']);
});
