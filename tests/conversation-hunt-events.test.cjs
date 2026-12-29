const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { createEvents } = require('../electron/features/codex-app-server/events.cjs');

// A late update changes what an item says, never where it stands: a conversation opened again reads as it did live.
const load = rendererLoader({ './feed-parts': {} }, /^\.(?!.*\.(?:json|css|mjs)$)/);
const { applyEvents, emptyModel, fromSnapshot, prependHistoryEvents } = load('src/features/native-session/native-model.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts'), { latestResult } = load('src/features/reading/result-round.ts');

function conversation() {
  const live = [], stream = createEventStream({ agent: 'codex', transport: 'codex-app-server', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => live.push(event), () => 1000);
  const item = (itemId, kind, content, status = 'completed') => stream.publish('item.upsert', { kind, status, content }, { itemId });
  return { live, stream, item,
    begin(id) { stream.turn(id); stream.publish('turn.started', { origin: 'user', clientMessageId: id }); item(id, 'user-message', { text: id, clientMessageId: id }); },
    delta: (itemId, channel, text) => stream.publish('item.delta', { channel, text }, { itemId }),
    items: options => stream.snapshot(options).events.filter(event => event.type === 'item.upsert') };
}
const places = events => events.map(event => [event.itemId, event.turnId]);

test('the late copy of a generated picture stays in the turn that drew it, live and opened again', async () => {
  const { live, stream, item, begin } = conversation(), copied = Promise.withResolvers(), told = Promise.withResolvers();
  const path = 'C:/home/.codex/generated_images/s/cat.png', shown = { images: ['data:image/png;base64,AAAA'] };
  // The runtime's events reach the stored conversation as the router passes them on.
  const codex = createEvents({}, event => {
    stream.turn(event.turnId); stream.publish(event.type, event.payload, { itemId: event.itemId, occurredAtMs: event.occurredAtMs });
    if (event.payload.content.generated.copied) told.resolve();
  }, () => 1000, () => shown, text => text, () => copied.promise);
  begin('old');
  codex.notification('item/completed', { turnId: 'old', item: { id: 'cat', type: 'imageGeneration', status: 'completed', savedPath: path } });
  begin('new'); item('answer', 'agent-message', { text: 'A fraction' });
  copied.resolve({ images: shown.images, copy: { copied: 'cat.png' } });
  await told.promise;
  const snapshot = stream.snapshot({}), result = model => latestResult(nativeEntries(model), { idle: true, interrupted: false });
  assert.equal(live.at(-1).payload.content.generated.copied, 'cat.png');
  for (const model of [applyEvents(emptyModel(), live).model, fromSnapshot(snapshot)]) {
    assert.deepEqual([model.order, model.items.cat.turnId, model.items.cat.content.generated.copied], [['old', 'cat', 'new', 'answer'], 'old', 'cat.png']);
    assert.deepEqual([result(model).kind, result(model).anchor, model.lastSequence], ['text', 'answer', live.at(-1).sequence]);
  }
});

test('late output, plan words and results keep their item in its turn, one begun outside any turn too', () => {
  const { stream, item, begin, delta, items } = conversation();
  item('shell:1', 'command', { command: 'npm test' }, 'running');
  begin('old'); delta('plan', 'plan', 'one'); item('build', 'command', { command: 'build' }, 'running');
  stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'said' } }, { itemId: 'said', occurredAtMs: 5 });
  begin('new');
  delta('shell:1', 'output', 'ok'); delta('plan', 'plan', ' two'); delta('build', 'output', 'done'); item('said', 'agent-message', { text: 'said whole' });
  const kept = items();
  assert.deepEqual(places(kept), [['shell:1', null], ['old', 'old'], ['plan', 'old'], ['build', 'old'], ['said', 'old'], ['new', 'new']]);
  assert.deepEqual([kept[0].payload.content.output, kept[2].payload.content.text, kept[3].payload.content.output, kept[4].occurredAtMs], ['ok', 'one two', 'done', 5]);
});

test('an update between two pages loses and repeats no item, and the live events go on from the newest sequence', () => {
  const { live, stream, item, begin, delta } = conversation(), ids = ['q'];
  begin('q');
  for (let i = 0; i < 9; i++) { item(`m${i}`, 'agent-message', { text: `m${i}` }); ids.push(`m${i}`); }
  begin('last'); ids.push('last');
  const reopened = stream.snapshot({ tailVisible: 1, tailRaw: 1 });
  let model = fromSnapshot(reopened);
  item('m0', 'agent-message', { text: 'm0 whole' });
  assert.equal(reopened.lastSequence, live.at(-1).sequence - 1);
  for (let cursor = reopened.historyCursor; cursor;) {
    const page = stream.historyPage({ cursor, limit: 3 });
    model = prependHistoryEvents(model, page); cursor = page.historyCursor;
    delta('m1', 'text', '+');
  }
  assert.deepEqual([model.order, model.items.m0.content.text], [ids, 'm0 whole']);
});

test('work of an earlier turn that still runs comes with the tail, so its next piece finds the output before it', () => {
  const { live, stream, item, begin, delta, items } = conversation(), tail = { tailVisible: 1, tailRaw: 1 };
  begin('old'); item('watch', 'command', { command: 'watch' }, 'running'); item('idle', 'command', { command: 'idle' }, 'running'); begin('new');
  delta('watch', 'output', 'first ');
  assert.deepEqual(places(items(tail)), [['watch', 'old'], ['new', 'new']], 'a step that said nothing since stays on the earlier page');
  const model = fromSnapshot(stream.snapshot(tail));
  delta('watch', 'output', 'second');
  const { watch } = applyEvents(model, live.slice(-1)).model.items;
  assert.deepEqual([watch.content.command, watch.deltas.output], ['watch', 'first second']);
});
