// What a reply being written costs where nobody sees it, counted on the real store: a covered card and a hidden window hear of more words once, as they are seen again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const event = (sequence, type, payload, itemId = null) => ({ schemaVersion: 1, eventId: `e${sequence}`, sequence, connectionEpoch: 'e', provider: 'claude', transport: 'claude-sdk',
  projectId: 'p', terminalId: 't1', runtimeSessionId: 'rs', providerSessionId: null, runId: null, turnId: 'turn', itemId, receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload });

// An opened project's session whose reply has begun. told: how often its conversation (view), another reader of it (plain) and a reader of every session (all) hear.
async function opened(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  const marks = new Set(), frames = new Map(), told = { view: 0, plain: 0, all: 0 }, slot = Object.assign(new EventTarget(), { style: { display: '' } });
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible', documentElement: { hasAttribute: name => marks.has(name) } });
  Object.defineProperty(page, 'hidden', { get: () => page.visibilityState === 'hidden' });
  let asked = 0, emit, reader, sequence = 1, styled;
  const snapshot = async () => ({ ok: true, value: { runtimeSessionId: 'rs', lastSequence: 1, events: [event(1, 'session.state', { state: 'running', reason: null })] } });
  stubGlobals(t, { document: page, MutationObserver: class { constructor(run) { styled = run; } observe() {} disconnect() { styled = null; } },
    requestAnimationFrame: run => { frames.set(++asked, run); return asked; }, cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return () => {}; }, snapshot } } } }, () => store.disposeNativeStore());
  const react = { useSyncExternalStore: (subscribe, read) => { const name = reader; if (name) subscribe(() => { told[name]++; }); return read(); } };
  const store = rendererLoader({ react }, /native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  store.ensureNativeSession('t1'); await settle();
  reader = 'view'; store.useNativeEntry('t1', true); reader = 'plain'; store.useNativeEntry('t1'); reader = 'all'; store.useNativeEntries(); reader = null;
  store.placeSession('t1', { closest: name => name === '.project-slot' ? slot : null });
  const change = () => page.dispatchEvent(new Event('visibilitychange'));
  const w = { store, frames, told, change, send: (type, payload, item) => emit(event(++sequence, type, payload, item)), say: (text, item = 'a1') => w.send('item.delta', { channel: 'text', text }, item),
    model: () => store.useNativeEntry('t1').model, text: () => w.model().items.a1.deltas.text, reset: () => Object.assign(told, { view: 0, plain: 0, all: 0 }),
    cover(on) { const oldValue = slot.style.display ? 'display: none;' : ''; slot.style.display = on ? 'none' : ''; styled?.([{ target: slot, attributeName: 'style', oldValue }]); },
    hide(on) { page.visibilityState = on ? 'hidden' : 'visible'; change(); }, minimize(on) { if (on) marks.add('data-unseen'); else marks.delete('data-unseen'); change(); },
    // Time passes; a page in view draws every 10 ms, one that is hidden or minimized never.
    async pass(ms) { for (let at = 0; at < ms; at += 10) { t.mock.timers.tick(10); if (!page.hidden && !marks.size) { const due = [...frames.values()]; frames.clear(); for (const run of due) run(0); } await settle(); } },
    async pieces(count) { for (let piece = 0; piece < count; piece++) { w.say(`${piece},`); await w.pass(20); } } };
  w.send('turn.started', {}); w.say('a'); await w.pass(1000); w.reset();
  return w;
}
const WORDS = `a${Array.from({ length: 500 }, (_, piece) => `${piece},`).join('')}`, ONCE = { view: 1, plain: 1, all: 1 }, NEVER = { view: 0, plain: 0, all: 0 };

test('in view, 500 pieces 20 ms apart draw the conversation again once in 0.1 s', async t => {
  const w = await opened(t);
  await w.pieces(500); await w.pass(200);
  assert.ok(w.told.view >= 80 && w.told.view <= 101, `${w.told.view}`);
  assert.equal(w.text(), WORDS);
});

for (const [name, away] of [['a card covered by another project', 'cover'], ['a hidden window', 'hide'], ['a minimized window', 'minimize']]) {
  test(`${name} hears of none of 500 pieces, has folded each, and is told once as it is seen again`, async t => {
    const w = await opened(t);
    w[away](true); await w.pieces(500);
    assert.deepEqual([w.told, w.text(), w.frames.size], [NEVER, WORDS, 0]);
    w.say('last');
    w[away](false);
    assert.deepEqual([w.told, w.text()], [ONCE, `${WORDS}last`], 'at once and whole, also what still waited to be folded');
    w[away](false); await w.pass(1000);
    assert.deepEqual(w.told, ONCE, 'and nothing after');
    w.say('x'); await w.pass(200); assert.equal(w.told.view, 2, 'seen, it hears as ever');
  });

  test(`${name} hears of every control change without the return, with the words before it, and not again on return`, async t => {
    const w = await opened(t);
    w[away](true);
    const changes = [['request.opened', { requestId: 'q', kind: 'question' }], ['request.resolved', { requestId: 'q' }], ['error', { message: 'no', willRetry: true }],
      ['mode.updated', { mode: 'plan' }], ['input.receipt', { clientMessageId: 'u', status: 'queued' }], ['turn.completed', { status: 'completed' }], ['session.state', { state: 'idle', reason: null }]];
    for (const [index, [type, payload]] of changes.entries()) {
      w.reset(); w.say('b'); await w.pass(20); assert.deepEqual(w.told, NEVER, `words before ${type}`);
      w.send(type, payload);
      // A covered card in a window that draws hears of these three with the next frame, as every card does.
      if (away === 'cover' && ['input.receipt', 'turn.completed', 'session.state'].includes(type)) await w.pass(10);
      assert.deepEqual([w.told, w.text()], [ONCE, `a${'b'.repeat(index + 1)}`], type);
    }
    w.reset(); w[away](false); await w.pass(1000);
    assert.deepEqual([w.told, w.model().turn.running], [NEVER, false], 'an end already told is not told again');
  });
}

test('words that waited for their pace as the window was hidden wait on; hidden and covered at once, they wait until both are over', async t => {
  const w = await opened(t);
  w.say('b'); await w.pass(10); w.say('c'); await w.pass(10); w.reset();
  w.hide(true); await w.pass(1000); assert.deepEqual(w.told, NEVER);
  w.cover(true); w.hide(false); await w.pass(1000); assert.deepEqual(w.told, NEVER);
  w.hide(true); w.cover(false); await w.pass(1000); assert.deepEqual(w.told, NEVER);
  w.hide(false); assert.deepEqual([w.told, w.text()], [ONCE, 'abc']);
});
