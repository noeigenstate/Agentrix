const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');

test('terminal start forwards only the terminal id from the renderer', () => {
  const handlers = new Map(), starts = [];
  registerTerminalIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {}, startTerminal: (...args) => starts.push(args) });
  handlers.get('terminal:start')('terminal', true, { sessionKey: 'renderer-value' });
  assert.deepEqual(starts, [['terminal']]);
});

test('an approved terminal restart preserves dispatched calls and a refused restart changes nothing', async () => {
  const handlers = new Map(), events = [];
  let approved = false;
  registerTerminalIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {},
    confirmTerminalClose: async () => approved,
    forgetRestorePlan: id => events.push(['forget', id]),
    disposeTerminal: (id, options) => events.push(['dispose', id, options]),
    startTerminal: id => events.push(['start', id]) });
  assert.equal(await handlers.get('terminal:restart')('terminal'), false);
  assert.deepEqual(events, []);
  approved = true;
  assert.equal(await handlers.get('terminal:restart')('terminal'), true);
  assert.deepEqual(events, [['forget', 'terminal'], ['dispose', 'terminal', { preserveCalls: true }], ['start', 'terminal']]);
});

test('injected restartPane is awaited by terminal:restart and terminal:restartProject without skipping Antigravity panes', async () => {
  const handlers = new Map(), restarted = [];
  const gate = Promise.withResolvers();
  const project = { id: 'p1', terminals: [{ id: 't2' }, { id: 't3' }] };
  const sessions = new Map([
    ['p1', { nativeMode: 'agy-acp' }],
    ['t2', { nativeMode: 'codex-app-server' }],
  ]);
  registerTerminalIpc({
    handle: (name, fn) => handlers.set(name, fn), listen() {},
    findProject: () => project,
    hasSession: id => sessions.has(id),
    getSession: id => sessions.get(id),
    confirmTerminalClose: async () => true,
    confirmProjectRestart: async (_id, panes) => { restarted.push(['confirm', panes]); return true; },
    restartPane: async id => {
      restarted.push(['begin', id]);
      if (id === 'p1') await gate.promise;
      restarted.push(['end', id]);
    },
  });
  const single = handlers.get('terminal:restart')('p1');
  for (let i = 0; i < 5 && !restarted.some(([k, id]) => k === 'begin' && id === 'p1'); i++) await Promise.resolve();
  assert.deepEqual(restarted, [['begin', 'p1']]);
  gate.resolve();
  assert.equal(await single, true);
  assert.deepEqual(restarted, [['begin', 'p1'], ['end', 'p1']]);

  restarted.length = 0;
  assert.equal(await handlers.get('terminal:restartProject')('p1'), true);
  assert.deepEqual(restarted[0], ['confirm', ['p1', 't2']]);
  assert.ok(restarted.some(([k, id]) => k === 'end' && id === 'p1'));
  assert.ok(restarted.some(([k, id]) => k === 'end' && id === 't2'));
});
