const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// A native session's model as a long stream builds it: a completed snapshot that gives its words as blocks, an earlier page that holds an event
// twice, the cost of one streamed piece in a long conversation, and how many readers the store tells of one event. A fake bridge stands in for main.
const loadNative = rendererLoader({ './i18n': { t: text => text } }, /native-(model|words|bridge)\.ts$/);
const { applyEvents, emptyModel, fromSnapshot, prependHistoryEvents } = loadNative('src/features/native-session/native-model.ts');
const { messageText, planText } = loadNative('src/features/native-session/native-words.ts');
const turns = async () => { for (let round = 0; round < 20; round++) await null; };

function stream(base = {}) {
  let sequence = 0;
  return (type, payload, extra = {}) => {
    sequence = extra.sequence ?? sequence + 1;
    return { schemaVersion: 1, eventId: `e${sequence}`, sequence, connectionEpoch: 'ep1', provider: 'claude', transport: 'claude-sdk', projectId: 'p1', terminalId: 't1',
      runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId: null, itemId: null, receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload, ...base, ...extra };
  };
}
const said = (ev, id, text, kind = 'agent-message') => ev('item.upsert', { kind, status: 'completed', content: { text } }, { itemId: id });

test('a completed snapshot that gives its words as blocks replaces the pieces streamed before it; blocks without words keep them', () => {
  const blocks = [{ type: 'text', text: 'the whole ' }, { type: 'text', text: 'answer' }], fold = (channel, kind, content) => {
    const ev = stream();
    return applyEvents(emptyModel(), [ev('item.delta', { channel, text: 'partial' }, { itemId: 'a1' }), ev('item.upsert', { kind, status: 'completed', content }, { itemId: 'a1' })]).model.items.a1;
  };
  assert.deepEqual([messageText(fold('text', 'agent-message', { text: blocks })), messageText(fold('text', 'agent-message', { content: blocks })), planText(fold('plan', 'plan', { text: blocks }))],
    ['the whole \nanswer', 'the whole \nanswer', 'the whole \nanswer']);
  assert.equal(messageText(fold('text', 'agent-message', { content: [{ type: 'image' }] })), 'partial', 'blocks that hold no words leave the streamed words');
});

test('an earlier page that holds an event twice draws it once, and the tail it goes before stays as it was', () => {
  const ev = stream(), old = stream();
  const tail = fromSnapshot({ runtimeSessionId: 'rs1', lastSequence: 41, events: [ev('session.state', { state: 'idle', reason: null }, { sequence: 40 }), said(ev, 'u9', 'question', 'user-message')],
    hasEarlier: true, historyCursor: 'c40' });
  const compacted = old('context.compacted', { trigger: 'auto', preTokens: 9, postTokens: 3 }, { sequence: 5, replay: true }), first = said(old, 'u1', 'first', 'user-message');
  const shown = prependHistoryEvents(tail, { runtimeSessionId: 'rs1', historyCursor: null, hasEarlier: false, events: [first, compacted, { ...compacted }, first] });
  assert.deepEqual(shown.order, ['notice:5', 'u1', 'u9']);
});

// The time one streamed piece takes to fold, per piece, the median of several runs: the same machine measures both lengths.
function pieceCost(length) {
  const ev = stream(), events = [ev('session.state', { state: 'running', reason: null })];
  for (let index = 0; index < length; index++) events.push(said(ev, `m${index}`, `message ${index}`, index % 2 ? 'agent-message' : 'user-message'));
  let { model } = applyEvents(emptyModel(), events);
  const runs = [];
  for (let run = 0; run < 9; run++) {
    const started = performance.now();
    for (let piece = 0; piece < 200; piece++) ({ model } = applyEvents(model, [ev('item.delta', { channel: 'text', text: 'x' }, { itemId: 'live' })]));
    runs.push((performance.now() - started) / 200);
  }
  return runs.sort((a, b) => a - b)[4];
}

test('a streamed piece costs about the same in a conversation of 2000 items as in one of 250, and every model keeps the items it had', t => {
  const short = pieceCost(250), long = pieceCost(2000);
  t.diagnostic(`per piece: 250 items ${(short * 1000).toFixed(1)} µs, 2000 items ${(long * 1000).toFixed(1)} µs`);
  assert.ok(long < short * 3, `a piece of a long conversation costs ${long.toFixed(4)} ms against ${short.toFixed(4)} ms`);
  const ev = stream(), models = [emptyModel()];
  for (let index = 0; index < 150; index++) models.push(applyEvents(models.at(-1), [said(ev, `x${index}`, `${index}`)]).model);
  assert.ok(models.every((model, index) => model.order.length === index && model.order.every(id => model.items[id]?.content.text === id.slice(1)) && !model.items[`x${index}`]),
    'each model reads its own items and none of a later one');
});

test('an item named like what every object has (__proto__, constructor, toString) is an item like any other, also once the recent items are merged below', () => {
  const ev = stream(), ids = ['__proto__', 'constructor', 'toString'];
  const first = applyEvents(emptyModel(), ids.flatMap(id => [ev('item.delta', { channel: 'text', text: 'x' }, { itemId: id }), said(ev, id, id)])).model;
  const full = applyEvents(first, Array.from({ length: 70 }, (_, index) => said(ev, `m${index}`, `${index}`))).model;
  const merged = applyEvents(full, [said(ev, 'last', 'last')]).model;
  for (const model of [first, merged]) assert.deepEqual([model.order.slice(0, 3), ids.map(id => model.items[id]?.content.text), 'undefined' in model.items], [ids, ids, false]);
});

test('one event tells only the readers it concerns, once: of twenty cards, a turn that ends redraws its own and the usage panel', async () => {
  const told = [], ids = Array.from({ length: 20 }, (_, index) => `t${index + 1}`), streams = Object.fromEntries(ids.map(id => [id, stream({ terminalId: id, runtimeSessionId: `rs-${id}` })]));
  let reader = null, emit = null;
  const react = { ...React, useSyncExternalStore: (subscribe, read) => { const who = reader; subscribe(() => told.push(who)); return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts'), saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const bridge = { onEvent: listener => { emit = listener; return () => {}; },
    snapshot: async id => ({ ok: true, value: { runtimeSessionId: `rs-${id}`, lastSequence: 1, events: [streams[id]('session.state', { state: 'running', reason: null })] } }) };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: { nativeSession: bridge } }) });
  try {
    for (const id of ids) store.ensureNativeSession(id);
    await turns();
    for (const id of ids) { reader = id; store.useNativeEntry(id); }
    reader = 'usage'; store.useUsageRevision();
    emit(streams.t1('turn.completed', { status: 'completed' }));
    assert.deepEqual(told.sort(), ['t1', 'usage']);
    assert.equal(store.useNativeEntry('t1').model.turn.status, 'completed');
  } finally { store.disposeNativeStore(); if (saved) Object.defineProperty(globalThis, 'window', saved); else delete globalThis.window; }
});
