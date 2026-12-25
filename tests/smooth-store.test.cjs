const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

// Four sessions answering at once, on the real store: their pieces are folded together with the window's next frame, each terminal's readers hear of their
// own alone, and a window that draws no frame hears of them all the same.
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const event = (terminalId, sequence, type, payload, itemId = null) => ({ schemaVersion: 1, eventId: `${terminalId}-${sequence}`, sequence, connectionEpoch: 'e',
  provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId, runtimeSessionId: `rs-${terminalId}`, providerSessionId: null, runId: null, turnId: 'turn', itemId,
  receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload });

async function streaming(t, hidden = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frames = new Map(), document = { hidden }, ids = ['t1', 't2', 't3', 't4'], sequence = Object.fromEntries(ids.map(id => [id, 1]));
  let asked = 0, emit, reader, heard = {};
  const snapshot = async id => ({ ok: true, value: { runtimeSessionId: `rs-${id}`, lastSequence: 1, events: [event(id, 1, 'session.state', { state: 'running', reason: null })] } });
  stubGlobals(t, { document, requestAnimationFrame: callback => { frames.set(++asked, callback); return asked; }, cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return () => {}; }, snapshot } } } });
  // One reader per terminal and one of all of them, each counting how often it is told.
  const react = { useSyncExternalStore: (subscribe, read) => { const name = reader; if (name) { heard[name] = 0; subscribe(() => { heard[name]++; }); } return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  t.after(() => store.disposeNativeStore());
  for (const id of ids) store.ensureNativeSession(id);
  await settle();
  for (reader of ids) store.useNativeEntry(reader);
  reader = 'all'; store.useNativeValue(all => all.size); reader = null;
  return { ids, heard, frames, document, send: (id, type, payload, item) => emit(event(id, ++sequence[id], type, payload, item)),
    say: (id, text) => emit(event(id, ++sequence[id], 'item.delta', { channel: 'text', text }, 'a1')),
    draw: async () => { const due = [...frames.values()]; frames.clear(); for (const callback of due) callback(0); await settle(); },
    text: id => store.useNativeEntry(id).model.items.a1?.deltas.text ?? '' };
}

test('four sessions answering in one frame are folded together, and each tells its own readers once', async t => {
  const w = await streaming(t);
  for (const piece of ['a', 'b', 'c']) for (const id of w.ids) w.say(id, piece);
  assert.equal(w.frames.size, 1, 'one frame is asked for, whatever the number of terminals');
  await w.draw();
  assert.deepEqual(w.ids.map(id => w.heard[id]), [1, 1, 1, 1]);
  assert.equal(w.heard.all, 1, 'all four share one commit');
  assert.deepEqual(w.ids.map(w.text), ['abc', 'abc', 'abc', 'abc'], 'in the order they came');
  w.say('t2', 'd'); await w.draw();
  assert.deepEqual(w.ids.map(id => w.heard[id]), [1, 2, 1, 1], 'one terminal’s news leaves the others’ readers alone');
  t.mock.timers.tick(1000); await settle();
  assert.equal(w.heard.t2, 2, 'the frame that was drawn leaves no timer to tell again');
});

test('a hidden window folds after 16 ms without a frame, and one hidden while it waits for its frame loses nothing', async t => {
  const w = await streaming(t, true);
  w.say('t1', 'last');
  assert.equal(w.frames.size, 0);
  t.mock.timers.tick(16);
  assert.equal(w.text('t1'), 'last');
  w.document.hidden = false; w.say('t1', ' words'); w.document.hidden = true;
  t.mock.timers.tick(50);
  assert.equal(w.text('t1'), 'last words', 'the frame never came');
  assert.equal(w.frames.size, 0, 'and is asked for no more');
});

test('the end of a turn folds at once and is drawn once, with the frame; a question, a switch and a failure are drawn at once', async t => {
  const w = await streaming(t);
  w.say('t1', 'the end'); w.say('t2', 'more');
  w.send('t1', 'input.receipt', { clientMessageId: 'm', status: 'consumed' }); w.send('t1', 'turn.completed', { status: 'completed' }); w.send('t1', 'session.state', { state: 'idle', reason: null });
  assert.deepEqual([w.text('t1'), w.text('t2')], ['the end', ''], 'whoever reads it now has it whole');
  assert.equal(w.heard.t1, 0);
  await w.draw();
  assert.deepEqual([w.text('t2'), w.heard.t1, w.heard.t2], ['more', 1, 1]);
  w.send('t1', 'error', { message: 'no', willRetry: false });
  assert.deepEqual([w.heard.t1, w.heard.t2], [2, 1]);
  await w.draw(); t.mock.timers.tick(1000);
  assert.equal(w.heard.t1, 2, 'and not again with the frame');
  w.document.hidden = true; w.send('t1', 'session.state', { state: 'running', reason: null });
  assert.equal(w.heard.t1, 3, 'a window that draws no frame is told of a state at once');
});

test('views that fit the frame budget share one commit; the rest lead the next frame and none is left out', async t => {
  let now = 0, step = 10, odd = false;
  t.mock.method(performance, 'now', () => (odd = !odd) ? now : (now += step));
  const w = await streaming(t), heard = () => w.ids.map(id => w.heard[id]);
  // Unmeasured sessions all count as fitting and share one commit (4 × 2.5 ms recorded).
  for (const id of w.ids) w.say(id, 'a');
  await w.draw();
  assert.deepEqual([heard(), w.heard.all, w.frames.size], [[1, 1, 1, 1], 1, 0]);
  // At 2.5 ms each, only one fits the 4.2 ms budget; t1 measures down to 1.5 ms.
  step = 1.5;
  for (const id of w.ids) w.say(id, 'b');
  await w.draw();
  assert.deepEqual([heard(), w.heard.all, w.ids.map(w.text)], [[2, 1, 1, 1], 2, ['ab', 'ab', 'ab', 'ab']], 'all fold, one draws');
  // t1 gets new work, yet waiting t2 goes before it; t2 measures at 1.5 ms and shares the commit with t1 (2.5 + 1.5 <= 4.2).
  w.say('t1', 'c');
  step = 3;
  await w.draw();
  assert.deepEqual([heard(), w.heard.all], [[3, 2, 1, 1], 3], 'waiting t2 leads and packs with fitting t1 in one commit');
  // t3 and t4 wait at 2.5 ms each: t3 draws alone and measures at 6 ms (> 4.2 ms budget), then t4 draws alone.
  step = 6;
  await w.draw();
  assert.deepEqual([heard(), w.heard.all], [[3, 2, 2, 1], 4]);
  step = 1.5;
  await w.draw();
  assert.deepEqual([heard(), w.heard.all, w.frames.size], [[3, 2, 2, 2], 5, 0]);
  // A session over the 4.2 ms budget (t3 at 6 ms) still goes when first so nobody is left out; cheap peers pack after.
  for (const id of ['t3', 't1', 't2', 't4']) w.say(id, 'd');
  step = 1.5;
  await w.draw();
  assert.deepEqual([heard(), w.heard.all], [[3, 2, 3, 2], 6], 'over-budget t3 still draws alone first');
  await w.draw();
  assert.deepEqual([heard(), w.heard.all], [[4, 3, 3, 2], 7], 't1 and t2 (1.5 + 1.5 <= 4.2) share one commit');
  await w.draw();
  assert.deepEqual([heard(), w.heard.all, w.frames.size], [[4, 3, 3, 3], 8, 0]);
});
