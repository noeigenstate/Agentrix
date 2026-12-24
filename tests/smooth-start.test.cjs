const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadMainWindow } = require('../electron/app/window-startup.cjs');

function fixture(t, projects) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], load = Promise.withResolvers();
  const host = {
    Tray: class { setToolTip() {} on() {} }, trayImage: () => null, trayMenu() {}, showWindow() {}, Menu: { setApplicationMenu() {} },
    t: text => text, process: { platform: 'win32' }, store: { projects }, quitting: false,
    captureBranch: project => calls.push(project.id),
    window: { loadURL: url => { calls.push(url); return load.promise; } },
  };
  return { host, calls, load, opened: loadMainWindow(host) };
}

test('the page loads before any project’s Git branch is read, and the branches follow one at a time', async t => {
  const { calls, load, opened } = fixture(t, [{ id: 'a' }, { id: 'b' }]);
  assert.deepEqual(calls, ['agentrix://app/index.html']);
  load.resolve();
  await opened;
  assert.equal(calls.length, 1, 'the page asks for its workspace first');
  const seen = [];
  for (let i = 0; i < 40; i++) { t.mock.timers.tick(50); seen.push(calls.length); }
  assert.deepEqual(calls.slice(1), ['a', 'b']);
  assert.ok(seen.includes(2), 'main answers the page between two projects');
});

test('a project removed before its turn, or an app that quits, reads no branch', async t => {
  const projects = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const { host, calls, load, opened } = fixture(t, projects);
  load.resolve();
  await opened;
  host.store.projects = projects.slice(1);
  while (calls.length < 2) t.mock.timers.tick(50);
  host.quitting = true;
  t.mock.timers.tick(5000);
  assert.deepEqual(calls.slice(1), ['b']);
});

test('a page that cannot load still fails the start and reads no branch', async t => {
  const { calls, load, opened } = fixture(t, [{ id: 'a' }]);
  load.reject(new Error('ERR_FAILED'));
  await assert.rejects(opened, /ERR_FAILED/);
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 1);
});
