// What the conversations of many agents cost while they reply, counted: views told, layouts asked for, characters kept.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
const event = (terminalId, sequence, type, payload, itemId = null) => ({ schemaVersion: 1, eventId: `${terminalId}-${sequence}`, sequence, connectionEpoch: 'e',
  provider: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId, runtimeSessionId: `rs-${terminalId}`, providerSessionId: null, runId: null, turnId: 'turn', itemId,
  receivedAtMs: sequence, occurredAtMs: sequence, replay: false, type, payload });

// Eight sessions with a reply begun, on the real store. page.opened: the project opened, the others' slots taken off the page.
async function eight(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const ids = Array.from({ length: 8 }, (_, index) => `t${index}`), page = { opened: null }, frames = new Map(), told = {}, sequence = Object.fromEntries(ids.map(id => [id, 1]));
  let asked = 0, emit, reader;
  t.mock.method(performance, 'now', () => 0);
  const snapshot = async id => ({ ok: true, value: { runtimeSessionId: `rs-${id}`, lastSequence: 1, events: [event(id, 1, 'session.state', { state: 'running', reason: null })] } });
  stubGlobals(t, { document: { hidden: false }, requestAnimationFrame: run => { frames.set(++asked, run); return asked; }, cancelAnimationFrame: id => frames.delete(id),
    window: { agentrix: { nativeSession: { onEvent: listener => { emit = listener; return () => {}; }, snapshot } } } }, () => store.disposeNativeStore());
  const react = { useSyncExternalStore: (subscribe, read) => { const name = reader; if (name) { told[name] = 0; subscribe(() => { told[name]++; }); } return read(); } };
  const store = rendererLoader({ react },/native-(model|bridge)\.ts$/)('src/features/native-session/native-store.ts');
  for (const id of ids) store.ensureNativeSession(id);
  await settle();
  for (reader of ids) store.useNativeEntry(reader);
  reader = null;
  for (const id of ids) {
    const slot = Object.assign(new EventTarget(), { style: { get display() { return page.opened && page.opened !== id ? 'none' : ''; } } });
    store.placeSession(id, { closest: name => name === '.project-slot' ? slot : page.opened ? null : slot });
  }
  const w = { ids, page, told, frames, pass: ms => t.mock.timers.tick(ms), send: (id, type, payload, item) => emit(event(id, ++sequence[id], type, payload, item)),
    say: (id, text) => w.send(id, 'item.delta', { channel: 'text', text }, 'a1'), text: id => store.useNativeEntry(id).model.items.a1.deltas.text,
    draw: async () => { const due = [...frames.values()]; frames.clear(); for (const run of due) run(0); await settle(); },
    count: async run => { const before = { ...told }; await run(); return ids.map(id => told[id] - before[id]); } };
  for (const id of ids) w.say(id, 'a');
  while (frames.size) await w.draw();
  return w;
}

test('with no news of its return, a covered card is told of more words once in 0.1 s, not in every frame; opened, it reads them all, and a question is told at once', async t => {
  const w = await eight(t);
  w.page.opened = 't0'; w.pass(100);
  const heard = await w.count(async () => { for (let frame = 0; frame < 20; frame++) { for (const id of w.ids) w.say(id, 'b'); await w.draw(); w.pass(10); } });
  assert.equal(heard[0], 20, 'the opened project keeps its rate');
  assert.ok(heard.slice(1).every(times => times === 2), `behind it: ${heard.slice(1)}`);
  assert.ok(w.ids.every(id => w.text(id) === `a${'b'.repeat(20)}`), 'the store has every word, which the commit that opens a card reads');
  assert.deepEqual(await w.count(() => { w.say('t5', 'c'); w.send('t5', 'request.opened', { requestId: 'q', kind: 'question' }); }), [0, 0, 0, 0, 0, 1, 0, 0]);
});

test('the reader’s selection, which has the page laid out, is asked for only after it moved: code that comes to a page without any asks nothing', t => {
  const { replyPainter } = require('../src/features/reading/code-paint.ts');
  let asks = 0, moved;
  const slot = { closest: () => null }, text = data => ({ nodeType: 3, data, after() {}, remove() {} });
  const code = { className: 'language-ts', childNodes: [text('let a')], closest: () => ({ classList: { contains: () => false }, querySelector: () => null, style: { getPropertyValue: () => '' } }),
    get firstChild() { return this.childNodes[0]; }, textContent: 'let a' };
  code.parentElement = { closest: name => name === '.project-slot' ? slot : null };
  stubGlobals(t, { Highlight: Set, CSS: { highlights: new Map() }, NodeFilter: {}, StaticRange: class {}, IntersectionObserver: class { observe() {} unobserve() {} },
    getSelection: () => { asks++; return null; }, document: { addEventListener: (name, run) => { moved = run; }, createElement: () => text(''), createTextNode: text,
      createTreeWalker: () => { let at = -1; return { nextNode: () => ++at < 1, get currentNode() { return code.childNodes[0]; } }; } } });
  const reply = { querySelectorAll: selector => selector.includes('pre > code') ? [code] : [] };
  for (let times = 0; times < 3; times++) { const painter = replyPainter(); painter.paint(reply); painter.clear(); }
  assert.equal(asks, 0);
  moved(); const painter = replyPainter(); painter.paint(reply); painter.clear();
  assert.equal(asks, 1);
});

test('the parsed replies kept for conversations that may be gone hold two million characters at most, the newest ones', async t => {
  const posted = [];
  stubGlobals(t, { Worker: class { postMessage(data) { posted.push(data.id); queueMicrotask(() => this.onmessage({ data: { id: data.id, html: `<p>${data.text}</p>` } })); } terminate() {} } });
  const { parseMarkdown, parsedMarkdown } = require('../src/features/reading/markdown-parse.ts');
  const text = index => `${index} `.repeat(50_000 / 2).slice(0, 50_000), texts = Array.from({ length: 60 }, (_, index) => text(index % 10 + String(index)));
  for (const each of texts) await parseMarkdown(each);
  const kept = texts.filter(each => parsedMarkdown(each) !== undefined), size = kept.reduce((sum, each) => sum + each.length + parsedMarkdown(each).length, 0);
  assert.ok(size > 1_800_000 && size <= 2_000_000, `${size}`);
  assert.deepEqual(kept, texts.slice(-kept.length));
  const huge = 'x'.repeat(1_500_000); await parseMarkdown(huge);
  assert.equal(parsedMarkdown(huge)?.length, huge.length + 7, 'one larger than all of it is kept while it is the newest');
});
