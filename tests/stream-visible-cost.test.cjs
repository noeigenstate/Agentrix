// What a reply being written costs a window in view: the conversation is drawn again as often as its words are, and one more word lays out no other message.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { assertRule, readCss } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const event = (sequence, type, payload, itemId = null) => ({ schemaVersion: 1, eventId: `e${sequence}`, sequence, connectionEpoch: 'e', provider: 'claude', transport: 'claude-sdk',
  projectId: 'p', terminalId: 't1', runtimeSessionId: 'rs', providerSessionId: null, runId: null, turnId: 'turn', itemId, receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload });

// An opened project's session whose reply has begun, on the real store. view: how often its conversation is told; plain: how often any other reader is.
async function opened(t, small = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const page = { hidden: false }, frames = new Map(), told = { view: 0, plain: 0 }, slot = Object.assign(new EventTarget(), { style: {} });
  let asked = 0, emit, reader, sequence = 1;
  const snapshot = async () => ({ ok: true, value: { runtimeSessionId: 'rs', lastSequence: 1, events: [event(1, 'session.state', { state: 'running', reason: null })] } });
  stubGlobals(t, { document: { get hidden() { return page.hidden; } }, requestAnimationFrame: run => { frames.set(++asked, run); return asked; }, cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return () => {}; }, snapshot } } } }, () => store.disposeNativeStore());
  const react = { useSyncExternalStore: (subscribe, read) => { const name = reader; if (name) subscribe(() => { told[name]++; if (name === 'view') t.mock.timers.setTime(Date.now() + w.cost); }); return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  store.ensureNativeSession('t1'); await settle();
  reader = 'view'; store.useNativeEntry('t1', true); reader = 'plain'; store.useNativeEntry('t1'); reader = null;
  store.placeSession('t1', { closest: name => name === '.project-slot' || small ? slot : null });
  const w = { cost: 0, store, page, told, frames, pass: ms => t.mock.timers.tick(ms), send: (type, payload, item) => emit(event(++sequence, type, payload, item)),
    say: (text, item = 'a1', channel = 'text') => w.send('item.delta', { channel, text }, item), text: () => store.useNativeEntry('t1', true).model.items.a1.deltas.text,
    draw: async () => { while (frames.size) { const due = [...frames.values()]; frames.clear(); for (const run of due) run(0); await settle(); } } };
  w.send('turn.started', {}); w.say('a'); await w.draw();
  w.pass(1000); Object.assign(told, { view: 0, plain: 0 });
  return w;
}

test('an opened conversation is drawn again for growing words once in 0.1 s, at once after a pause, and reads all there are whenever it is drawn', async t => {
  const w = await opened(t);
  w.say('b'); await w.draw(); assert.equal(w.told.view, 1, 'words after a pause wait for nothing');
  for (const piece of 'cde') { w.pass(30); w.say(piece); await w.draw(); }
  assert.deepEqual([w.told, w.text()], [{ view: 1, plain: 4 }, 'abcde'], 'the other readers keep their rate');
  w.pass(9); assert.equal(w.told.view, 1);
  w.pass(1); assert.deepEqual([w.told.view, w.frames.size], [2, 0], 'told the moment the pace is over, with no frame more to wait for');
  w.pass(1000); assert.equal(w.told.view, 2, 'with nothing more to say nothing runs');
});

test('the pace is counted from the moment the view was told, not from the end of its drawing, so words come no later than they were drawn before', async t => {
  const w = await opened(t);
  w.cost = 5; w.say('b'); await w.draw(); w.cost = 0; w.say('c'); await w.draw();
  w.pass(94); assert.equal(w.told.view, 1);
  w.pass(1); assert.equal(w.told.view, 2, 'told 100 ms after it was told last: the drawing took 5 of them');
});

test('all but the last reply’s growing words is told with its frame, and so are the words that waited', async t => {
  const w = await opened(t), news = [['a step', () => w.send('item.upsert', { kind: 'command', status: 'running', content: {} }, 'c1')], ['what a "!" line prints', () => w.say('out', 'c1', 'output')],
    ['words of a reply that is not the last', () => w.say('x')], ['a reply’s first words', () => w.say('first', 'a2')], ['a receipt', () => w.send('input.receipt', { clientMessageId: 'u', status: 'queued' })],
    ['the end', () => w.send('turn.completed', { status: 'completed' })], ['words after the end', () => w.say('late', 'a2')]];
  w.say('b'); await w.draw();
  for (const [index, [name, send]] of news.entries()) { send(); await w.draw(); assert.equal(w.told.view, index + 2, name); }
  w.pass(1000); assert.equal(w.told.view, news.length + 1, 'nothing is told twice');
});

test('a question and a hidden window wait for no pace; a small card, which has one, gets no second', async t => {
  const w = await opened(t);
  w.say('b'); await w.draw(); w.say('c'); await w.draw();
  w.send('request.opened', { requestId: 'q', kind: 'question' }); assert.equal(w.told.view, 2);
  w.page.hidden = true; w.say('d'); w.pass(16); assert.equal(w.told.view, 3);
});
test('a small card’s conversation is told as its card is', async t => {
  const w = await opened(t, true);
  for (let piece = 0; piece < 30; piece++) { w.say('b'); await w.draw(); w.pass(10); }
  assert.equal(w.told.view, w.told.plain);
});

test('the native conversation’s scroller is a block: a flex box in a flex box had every message laid out twice for each word', () => {
  assertRule(readCss('src/features/native-session/native-session.css'), '.reading-view[data-native-session] .reading-scroll', { display: 'block' });
});
