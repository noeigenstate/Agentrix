const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// A streamed piece changes one item. What the view reads of the conversation for it must not grow with the conversation: a long session answered slower
// and slower, since each piece looked up every item again, three times over, through the layers the items are kept in.
const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/;
const { opensRound } = require('../src/features/reading/result-round.ts');
const load = rendererLoader({ './i18n': { t: text => text, currentLanguage: () => 'zh' }, './feed-parts': { opensRound, splitQuote: text => ({ rest: text }) } }, REAL);
const { nativeEntries, nativePending } = load('src/features/native-session/native-entries.ts');
const { applyEvents, emptyModel, itemsInOrder } = load('src/features/native-session/native-model.ts');
const { toldOnce } = load('src/features/native-session/native-notices.ts');

function stream() {
  let sequence = 0;
  return (type, payload, itemId = null) => ({ schemaVersion: 1, eventId: `e${++sequence}`, sequence, connectionEpoch: 'ep1', provider: 'claude', transport: 'claude-sdk', projectId: 'p1',
    terminalId: 't1', runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId: 'turn1', itemId, receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload });
}
const message = (ev, id, text, kind = 'agent-message') => ev('item.upsert', { kind, status: 'completed', content: { text } }, id);
const piece = (ev, id, text = '字') => ev('item.delta', { channel: 'text', text }, id);
// A conversation of `rounds` rounds of twenty steps each, its last reply begun.
function conversation(ev, rounds) {
  const events = [ev('session.state', { state: 'running', reason: null })];
  for (let round = 0; round < rounds; round++) {
    events.push(message(ev, `u${round}`, `问题 ${round}`, 'user-message'));
    for (let step = 0; step < 20; step++) events.push(ev('item.upsert', { kind: 'command', status: 'completed', content: { command: 'npm test' } }, `c${round}-${step}`));
    events.push(message(ev, `a${round}`, `回答 ${round}`));
  }
  return applyEvents(emptyModel(), [...events, piece(ev, 'last')]).model;
}
// What the view reads for one model, as NativeSession reads it.
const read = model => ({ entries: nativeEntries(model).filter(toldOnce(model)), pending: nativePending(model, []) });

test('a streamed piece in a conversation of 6,600 items looks up only the items that changed', t => {
  const ev = stream();
  let model = conversation(ev, 300), lookups = 0;
  // The next fold merges the items into one layer, which every later piece's fold hands on: each look into it is counted.
  ({ model } = applyEvents(model, [piece(ev, 'last')]));
  model = { ...model, items: Object.create(new Proxy(model.items, { get: (items, id) => { lookups++; return items[id]; } })) };
  ({ model } = applyEvents(model, [piece(ev, 'last')]));
  read(model);
  lookups = 0;
  const started = performance.now();
  for (let count = 0; count < 50; count++) { ({ model } = applyEvents(model, [piece(ev, 'last')])); read(model); }
  t.diagnostic(`${model.order.length} items: ${(lookups / 50).toFixed(1)} lookups and ${((performance.now() - started) / 50).toFixed(2)} ms a piece`);
  assert.ok(lookups / 50 < 100, `${lookups / 50} lookups a piece`);
  assert.equal(read(model).entries.at(-1).text, '字'.repeat(53), 'every piece is in the reply');
});

test('the items in order are those of the very model asked about: a new item, an older model read again, an earlier page and a changed step', () => {
  const ev = stream(), plain = model => model.order.map(id => model.items[id]);
  let model = conversation(ev, 4);
  const models = [model], step = events => { ({ model } = applyEvents(model, events)); models.push(model); };
  for (let count = 0; count < 3; count++) step([piece(ev, 'last')]);
  step([ev('item.upsert', { kind: 'command', status: 'failed', content: { command: 'npm test' } }, 'c1-3')]);
  step([message(ev, 'new', '新消息')]);
  // More changed items than one layer holds, so the layers are merged on the way.
  for (let index = 0; index < 90; index++) step([piece(ev, `more${index % 70}`)]);
  for (const each of [...models, ...models.toReversed(), models[2], models.at(-1), models[1]]) assert.deepEqual(itemsInOrder(each), plain(each));
  const asked = itemsInOrder(model);
  assert.equal(itemsInOrder(model), asked, 'one model gives one list');
});
