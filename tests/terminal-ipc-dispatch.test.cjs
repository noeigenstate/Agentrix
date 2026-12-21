const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');

// The preload on a stand-in ipcRenderer that keeps each channel's listeners as Electron does.
function bridge() {
  const listeners = new Map(), added = [];
  let api;
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: {
      on: (channel, listener) => { added.push(channel); listeners.set(channel, [...listeners.get(channel) ?? [], listener]); },
      removeListener: (channel, listener) => {
        const left = (listeners.get(channel) ?? []).filter(each => each !== listener);
        if (left.length) listeners.set(channel, left); else listeners.delete(channel);
      },
    },
  });
  const send = (channel, data) => { for (const listener of listeners.get(channel) ?? []) listener({}, data); };
  return { api, listeners, added, send };
}

test('each terminal channel is subscribed once, and a packet reaches only the panes of its terminal and session, in order', () => {
  const { api, added, send } = bridge(), heard = [];
  const stops = [
    api.onTerminalData(packet => heard.push(['t1', packet]), { id: 't1', sessionId: 's1' }),
    api.onTerminalData(packet => heard.push(['t2', packet]), { id: 't2', sessionId: 's2' }),
    api.onTerminalData(packet => heard.push(['all', packet])),
  ];
  assert.deepEqual(added, ['terminal:data'], 'three panes, one listener in the bridge');
  const first = { id: 't1', sessionId: 's1', seq: 1, data: 'a', replyView: 'v', needsAck: true }, second = { ...first, seq: 2, data: 'b' };
  send('terminal:data', first); send('terminal:data', second); send('terminal:data', { id: 't1', sessionId: 'old', seq: 3, data: 'c' });
  assert.deepEqual(heard.map(([who, packet]) => [who, packet.seq]), [['t1', 1], ['all', 1], ['t1', 2], ['all', 2], ['all', 3]],
    'its own pane and the unfiltered one, in the order they subscribed; another session reaches the unfiltered one alone');
  assert.equal(heard[0][1], first, 'the packet goes on as main sent it, its reply view and receipt included');
  stops.forEach(stop => stop());
});

test('sizes and pastes are routed the same way', () => {
  const { api, send } = bridge(), sizes = [], pastes = [];
  api.onTerminalSize(packet => sizes.push(packet.seq), { id: 't1', sessionId: 's1' });
  api.onTerminalPaste(packet => pastes.push(packet.pasteId), { id: 't1', sessionId: 's1' });
  send('terminal:size', { id: 't2', sessionId: 's2', seq: 1, cols: 80, rows: 24 }); send('terminal:size', { id: 't1', sessionId: 's1', seq: 2, cols: 80, rows: 24 });
  send('terminal:paste', { id: 't2', sessionId: 's1', pasteId: 1 }); send('terminal:paste', { id: 't1', sessionId: 's1', pasteId: 2 });
  assert.deepEqual([sizes, pastes], [[2], [2]]);
});

test('the bridge leaves the channel with its last pane, and a pane that leaves twice takes no other pane with it', () => {
  const { api, listeners, added, send } = bridge(), heard = [];
  const first = api.onTerminalData(() => heard.push('first'), { id: 't1', sessionId: 's1' });
  const second = api.onTerminalData(() => heard.push('second'), { id: 't1', sessionId: 's1' });
  first(); first();
  send('terminal:data', { id: 't1', sessionId: 's1', seq: 1 });
  assert.deepEqual([heard, listeners.has('terminal:data')], [['second'], true]);
  second();
  assert.equal(listeners.has('terminal:data'), false, 'no pane left, no listener left');
  api.onTerminalData(() => heard.push('again'), { id: 't1', sessionId: 's1' });
  send('terminal:data', { id: 't1', sessionId: 's1', seq: 2 });
  assert.deepEqual([heard.at(-1), added], ['again', ['terminal:data', 'terminal:data']], 'a new pane subscribes anew');
});
