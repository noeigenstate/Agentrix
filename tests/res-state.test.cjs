'use strict';
// The window's state when a change message comes late, is lost, or meets a full state on its way: the real sender and the real preload,
// with every message and every answer handed over by the test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStateBroadcaster } = require('../electron/app/public-state.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');

function openWindow(t) {
  const sent = [], asks = [];
  let api, onChanged = null, state = null;
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: {
      on: (_channel, listener) => { onChanged = listener; },
      removeListener: () => { onChanged = null; },
      invoke: channel => {
        assert.equal(channel, 'workspace:state');
        const ask = Promise.withResolvers();
        asks.push(ask);
        return ask.promise;
      },
    },
  });
  const main = createStateBroadcaster({ delta: true, publicState: () => state, send: (_channel, ...message) => { sent.push(message); } });
  t.after(() => main.dispose());
  return {
    asks,
    listen() { const seen = []; return { seen, off: api.onState(next => seen.push(next.uiZoom)) }; },
    // Main moves to state n; its message waits as message n until it is delivered.
    move(...states) { for (const n of states) { state = { projects: [], settings: {}, uiZoom: n }; main.flush(); } },
    deliver(...numbers) { for (const n of numbers) onChanged?.({}, ...sent[n - 1]); },
    // Main reads its state for a request as its own handler does; the answer reaches the page when it is given.
    read() { main.reset(); return { ok: true, value: state }; },
    async give(index, answer) {
      if (answer instanceof Error) asks[index].reject(answer); else asks[index].resolve(answer);
      await asks[index].promise.catch(() => {});
    },
  };
}

// A page on state 1 that got message 3 without message 2, and has asked for the full state.
function openGap(t) {
  const win = openWindow(t), page = win.listen();
  win.move(1, 2, 3);
  win.deliver(1, 3);
  assert.equal(win.asks.length, 1);
  return { win, page };
}

test('a late change does not win over the full state on its way, before or after the answer', async t => {
  const { win, page } = openGap(t), answer = win.read();
  win.deliver(2);
  await win.give(0, answer);
  win.deliver(2, 3);
  assert.deepEqual(page.seen, [1, 3]);
  assert.equal(win.asks.length, 1);
});

test('a full state main pushed after its answer wins over that answer, and one from before the gap does not', async t => {
  const { win, page } = openGap(t), answer = win.read();
  win.move(4, 5);
  win.deliver(4);
  await win.give(0, answer);
  win.deliver(5);
  assert.deepEqual(page.seen, [1, 4, 5]);
  assert.equal(win.asks.length, 1);

  const early = openWindow(t), first = early.listen();
  early.move(1, 2);
  early.deliver(2, 1);
  await early.give(0, early.read());
  assert.deepEqual(first.seen, [2]);
  assert.equal(early.asks.length, 1);
});

for (const [name, failure] of [['is refused', { ok: false, error: 'x' }], ['never arrives', new Error('gone')]]) {
  test(`a full state that ${name} is asked for once more, and a second failure ends the asking until the next gap`, async t => {
    const { win, page } = openGap(t);
    await win.give(0, failure);
    assert.equal(win.asks.length, 2);
    await win.give(1, win.read());
    assert.deepEqual(page.seen, [1, 3]);
    assert.equal(win.asks.length, 2);

    const twice = openGap(t);
    await twice.win.give(0, failure);
    await twice.win.give(1, failure);
    assert.equal(twice.win.asks.length, 2);
    twice.win.move(4);
    twice.win.deliver(4);
    await twice.win.give(2, twice.win.read());
    assert.deepEqual(twice.page.seen, [1, 4]);
  });
}

test('two gaps in a row end on the last state with one request each', async t => {
  const { win, page } = openGap(t), answer = win.read();
  win.move(4, 5, 6);
  win.deliver(5, 6, 4);
  await win.give(0, answer);
  assert.equal(win.asks.length, 2);
  await win.give(1, win.read());
  assert.equal(page.seen.at(-1), 6);
  assert.equal(win.asks.length, 2);
});

test('an answer a gone listener asked for is not handed to a later one, which gets the last state', async t => {
  const { win, page } = openGap(t), answer = win.read();
  page.off();
  win.move(4);
  win.deliver(4);
  const later = win.listen();
  await win.give(0, answer);
  assert.deepEqual(later.seen, []);
  assert.equal(win.asks.length, 2);
  await win.give(1, win.read());
  assert.deepEqual([page.seen, later.seen], [[1], [4]]);

  const left = openGap(t);
  left.page.off();
  await left.win.give(0, new Error('gone'));
  assert.equal(left.win.asks.length, 1, 'nobody listens, nothing is asked');
});

test('a listener that joins another while a full state is on its way gets it too', async t => {
  const { win, page } = openGap(t), joined = win.listen();
  await win.give(0, win.read());
  assert.deepEqual([page.seen, joined.seen], [[1, 3], [3]]);
  assert.equal(win.asks.length, 1);
});
