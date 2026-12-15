const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSshView } = require('../electron/features/ssh/view.cjs');
const { adapters, adapterOf, support } = require('../electron/features/cli-adapters/registry.cjs');

// A pane's view with a hand-run clock: `looks` holds each look a waiting line would take on its timer.
// `when(done)` waits until `done()` holds, asked each time the view writes a stays-a-terminal line, sets a timer or lets the login go.
function pane({ start, startTerminal = () => {}, reachable = false } = {}) {
  let at = 0, released = 0, lines = 0;
  const looks = [], notices = [], waits = new Set();
  const heard = () => waits.forEach(wait => { if (wait.done()) { waits.delete(wait); wait.resolve(); } });
  const when = done => new Promise(resolve => { waits.add({ done, resolve }); heard(); });
  const s = { terminalId: 't1', status: 'shell', ready: false, inputDirty: false, ownerTyped: false,
    terminal: { ready: Promise.resolve(), notice: text => notices.push(text), holdLink: () => () => { released++; heard(); },
      request: async () => ({ reachable }) } };
  const deps = {
    sessions: new Map([['t1', s]]), restorePlans: new Map(), startupErrors: new Map(), quitting: false,
    t: (text, values = {}) => {
      if (text.includes('这里仍是终端')) { lines++; heard(); }
      return text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? '');
    },
    adapters, adapterOf, support,
    later: look => { looks.push(look); heard(); }, now: () => at, report: assert.fail, broadcast() {}, legacyRestoreAgent: 'codex',
    store: { findTerminal: () => ({ project: { id: 'p1' }, record: {} }), setRestore() {} },
    routing: { seatsInfo: () => ({ leadAgent: 'codex' }) }, disposeTerminal: id => deps.sessions.delete(id), startTerminal,
    nativeSessions: { start: start || (async () => { throw new Error('远端没有登录。'); }) },
  };
  const view = createSshView(deps);
  return { deps, s, view, looks, notices, when, lines: () => lines, released: () => released, advance: ms => { at += ms; } };
}

test('lines waiting for a busy prompt share one timer per pane and show together at the idle prompt', async () => {
  const p = pane();
  p.view.enterSshView('t1', p.s);
  p.view.enterSshView('t1', p.s);
  await p.when(() => p.lines() === 2);
  assert.equal(p.looks.length, 1, 'one timer for the pane');
  p.looks.shift()();
  assert.deepEqual([p.looks.length, p.notices], [1, []]);
  p.s.ready = true;
  p.looks.shift()();
  assert.deepEqual([p.looks.length, p.notices.length], [0, 2]);
});

test('a waiting line stops at the limit, when the app quits and when the pane closes', async () => {
  for (const end of [p => p.advance(10 * 60_000), p => { p.deps.quitting = true; }, p => p.deps.sessions.delete('t1')]) {
    const p = pane();
    p.view.enterSshView('t1', p.s);
    await p.when(() => p.looks.length > 0);
    end(p);
    p.looks.shift()();
    assert.deepEqual([p.looks.length, p.notices], [0, []]);
  }
});

test('a view whose way back to a terminal fails still lets the login go and is no longer opening', async () => {
  const p = pane({ startTerminal: () => {} });
  p.deps.broadcast = () => { throw new Error('window gone'); };
  // The pane's terminal is gone by the time the start fails, so the view starts a new terminal and that step throws.
  p.deps.nativeSessions.start = async () => { p.deps.sessions.delete('t1'); throw new Error('远端没有登录。'); };
  p.deps.report = () => {};
  p.view.openSshView(p.s);
  assert.equal(p.view.sshViewOpening('t1'), true);
  await p.when(() => p.released() > 0);
  assert.deepEqual([p.released(), p.view.sshViewOpening('t1')], [1, false]);
});
