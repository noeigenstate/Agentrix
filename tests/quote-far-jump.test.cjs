// A quote's click goes to its message however far back it is: looked for in as few drawings as possible, reached at once when far, kept in the middle while
// what is around it takes its real height, lit once in view, and given up at any move of the reader. The page's nodes and observers are stood in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { soughtMessage } = require('../src/shared/message-jump.ts');
const { blocks } = require('../src/features/reading/useVisibleTail.ts');

const VIEW = 400, none = () => null, icons = { '@phosphor-icons/react': new Proxy({}, { get: () => none }) };
const settle = async () => { for (let turn = 0; turn < 30; turn++) await null; };

// A view 400 high at `top` of a conversation, with the quoted message 40 high at `place`; press: what a press of 显示更早的对话 answers (the message is drawn from the start without it).
function page(t, { place, top = 9000, height = 10_000, motion = 'smooth', press, folded = false }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = Object.assign(new EventTarget(), { documentElement: { dataset: { motion } }, activeElement: null }), frames = [], sizes = new Set(), sights = new Set();
  const p = { place, height, went: [], lit: [], presses: 0, drawn: !press, wrote: 0 };
  const inside = { closest: none }, field = { closest: () => field }, view = Object.assign(new EventTarget(), { scrollTop: top, clientHeight: VIEW, offsetHeight: VIEW, children: [],
    get scrollHeight() { return p.height; }, getBoundingClientRect: () => ({ top: 0, height: VIEW }), contains: node => node === inside, scrollTo(to) { p.wrote++; this.scrollTop = to.top; } });
  const message = { isConnected: true, dispatchEvent() {}, getClientRects: () => folded ? [] : [1], getBoundingClientRect: () => ({ top: p.place - view.scrollTop, height: 40 }),
    scrollIntoView({ behavior }) { p.went.push(behavior); if (behavior === 'instant') view.scrollTop = p.place - 180; },
    classList: { add: () => { p.lit.push('on'); folded = false; }, remove: () => p.lit.push('off') } };
  const button = { disabled: false, click() { p.presses++; soughtMessage().answer = press(p, soughtMessage()); } };
  const feed = { isConnected: true, closest: none, querySelectorAll: () => [], querySelector: selector => selector.includes('reading-earlier') ? p.noneLeft ? null : button : p.drawn ? message : null };
  const observer = set => class { constructor(run) { this.run = run; } observe() { set.add(this); } disconnect() { set.delete(this); } };
  stubGlobals(t, { document: doc, CSS: { escape: text => text }, matchMedia: () => ({ matches: false }), ResizeObserver: observer(sizes), IntersectionObserver: observer(sights),
    requestAnimationFrame: run => frames.push(run), cancelAnimationFrame() {} });
  const quote = { closest: selector => selector === '.conversation-feed' ? feed : view, contains: node => node === quote };
  const h = hookHarness('src/features/reading/ReplyQuote.tsx', { ...icons, './i18n': { t: text => text }, './useSeatNames.ts': { useTeam: none }, './Timeline': {}, './file-popup': {}, './message-quote': {}, './pasted-pictures': {}, './result-round': {},
    './user-speaker.ts': { leadName: none, memberNames: () => [], userSpeaker: () => ({ kind: 'owner' }) } }, { useLayoutEffect() {} });
  const draw = () => h.render('ReplyQuote', { asks: [{ id: 'u', text: 'which colour?', at: 0 }], projectId: 'p' }).result.props;
  const tell = (set, value) => { for (const each of [...set]) each.run(value); };
  return Object.assign(p, { view, inside, field, quote,
    click: detail => draw().onClick({ target: { closest: none }, currentTarget: quote, detail }), looking: () => draw()['aria-busy'] === true,
    // The reader: an event of theirs at a node, and whether it was kept from everybody else.
    does(name, target, more = {}) { const event = Object.assign(new Event(name, { cancelable: true }), more); Object.defineProperty(event, 'target', { value: target }); doc.dispatchEvent(event); return event.defaultPrevented; },
    async frame() { for (const run of frames.splice(0)) run(); await settle(); },
    grow(by) { p.place += by; p.height += by; tell(sizes); }, seen: isIntersecting => tell(sights, [{ isIntersecting }]), middle: () => p.place - view.scrollTop + 20, held: () => sizes.size > 0 });
}

test('a message more than two views away is gone to at once, a near one is glided to, and with motion off any is there at once', t => {
  for (const [place, motion, went] of [[9180 - 2 * VIEW, 'smooth', 'smooth'], [9179 - 2 * VIEW, 'smooth', 'instant'], [9180 - VIEW, 'off', 'instant']]) {
    const p = page(t, { place, motion }); p.click();
    assert.deepEqual(p.went, [went], `${place} ${motion}`);
    t.mock.timers.reset();
  }
});

test('the light begins when the message is in view and lasts its whole moment from then; a reader who goes elsewhere first sees none', t => {
  const p = page(t, { place: 8500 }); p.click(); p.seen(false);
  t.mock.timers.tick(900); assert.deepEqual(p.lit, []);
  p.seen(true); t.mock.timers.tick(1199); assert.deepEqual(p.lit, ['on']);
  t.mock.timers.tick(1); assert.deepEqual(p.lit, ['on', 'off']);
  p.click(); p.does('wheel', p.inside); p.seen(true); assert.equal(p.lit.length, 2);
});

test('there, the message stays in the middle while what is above takes its real height, for half a second', t => {
  const p = page(t, { place: 3000 }); p.click(); p.grow(108); assert.equal(p.middle(), VIEW / 2);
  t.mock.timers.tick(499); p.grow(-50); assert.equal(p.middle(), VIEW / 2);
  t.mock.timers.tick(1); assert.equal(p.held(), false, 'no lasting hold');
});

test('a glide is let go to its end before the place is checked, and one that stopped short is put right', t => {
  const p = page(t, { place: 8500 }); p.click(); assert.equal(p.held(), false);
  p.view.scrollTop = 8420; p.view.dispatchEvent(new Event('scrollend')); p.grow(0); assert.equal(p.middle(), VIEW / 2);
});

test('any gesture of the reader ends the hold at once, and so does the view going to its end; a message by the end is not held against following it', t => {
  const gestures = [p => p.does('wheel', p.inside), p => p.does('touchmove', p.inside), p => p.does('pointerdown', p.inside), p => p.does('keydown', p.inside, { key: 'PageDown' }),
    p => p.does('keydown', p.field, { key: 'Enter' }), p => { p.view.scrollTop = p.height - VIEW; p.grow(0); }];
  for (const gesture of gestures) {
    const p = page(t, { place: 3000 }); p.click(); gesture(p); const { wrote } = p; p.grow(100);
    assert.deepEqual([p.held(), p.wrote], [false, wrote], String(gesture));
    t.mock.timers.reset();
  }
  const end = page(t, { place: 9790, top: 9600 }); end.click(); assert.equal(end.held(), false);
});

test('a message folded with its round’s words is lit first, which unfolds it, and then gone to', async t => {
  const p = page(t, { place: 3000, folded: true }); p.click();
  assert.deepEqual([p.lit, p.went], [['on'], []]); await p.frame(); assert.deepEqual(p.went, ['instant']);
});

test('earlier parts are loaded one after the other past any number, the quote saying meanwhile that it looks, until the message is there', async t => {
  const p = page(t, { place: 3000, press: async at => { at.drawn = at.presses === 60; return true; } }); p.click();
  assert.equal(p.looking(), true); await settle(); assert.equal(p.presses, 1);
  for (let step = 0; step < 60; step++) await p.frame();
  assert.deepEqual([p.presses, p.went, p.looking()], [60, ['instant'], false]);
});

test('with no part left, or one that could not be loaded, the quote stops looking and the view stays where it is', async t => {
  for (const press of [async p => { p.noneLeft = true; return true; }, async () => false]) {
    const p = page(t, { place: 3000, press }); p.click(); await settle(); await p.frame();
    assert.deepEqual([p.presses, p.looking(), p.went, p.view.scrollTop], [1, false, [], 9000]);
    t.mock.timers.reset();
  }
});

test('a move of the reader, a second click or Escape ends the search at once; typing and other keys do not, and Escape in a field keeps its work', async t => {
  const ends = [[p => p.does('wheel', p.inside)], [p => p.does('pointerdown', p.inside)], [p => p.click()], [p => p.does('keydown', p.inside, { key: 'Escape' }), true],
    [p => p.does('keydown', p.field, { key: 'Escape' }), false]];
  for (const [end, kept] of ends) {
    let came;
    const p = page(t, { place: 3000, press: (_p, ask) => { p.ask = ask; return new Promise(resolve => { came = resolve; }); } }); p.click();
    p.does('keydown', p.field, { key: 'a' }); p.does('wheel', p.field); p.does('pointerdown', p.quote); assert.equal(p.looking(), true);
    const prevented = end(p); if (kept !== undefined) assert.equal(prevented, kept);
    assert.deepEqual([p.looking(), p.ask.ended.aborted], [false, true], String(end));
    p.drawn = true; came(true); await settle(); await p.frame();
    assert.deepEqual([p.presses, p.went, p.lit], [1, [], []], 'what still comes moves nothing');
    t.mock.timers.reset();
  }
});

const entries = (count, from = 0) => Array.from({ length: count }, (_, index) => ({ id: `${from + index}`, role: 'assistant', at: from + index, text: 'x' }));
// The window over a conversation whose end is followed; drawings: the windows its commits drew.
function tailOf(t, list, remote) {
  const drawings = [], state = { list: blocks(list), stuck: true }, node = { scrollTop: 0, scrollHeight: 1000, scrollTo() {} };
  stubGlobals(t, { requestAnimationFrame: run => queueMicrotask(run) });
  const h = hookHarness('src/features/reading/useVisibleTail.ts', { 'react-dom': { flushSync: run => { run(); render(); } } }); t.after(() => h.dispose());
  const render = () => { const { result } = h.render('useVisibleTail', state.list, 's', { current: node }, state.stuck, () => { state.stuck = false; }, remote); drawings.push(result.visible.length); return result; };
  return { state, drawings, render };
}

test('a double click is one: its second press does not end the search', async t => {
  const p = page(t, { place: 3000, press: () => new Promise(() => {}) }); p.click(1); p.click(2);
  assert.equal(p.looking(), true);
  p.click(1); assert.equal(p.looking(), false);
});

test('what is loaded is drawn up to the message in one step, with a page before it, and stays drawn until the reader is back at the end', async t => {
  const h = tailOf(t, entries(1200)), way = new AbortController();
  assert.equal(await h.render().reach(22, way.signal), true);
  assert.deepEqual([h.drawings[0], h.drawings.at(-1), new Set(h.drawings).size], [16, 1190, 2], 'one drawing, with no shrinking on the way');
  assert.equal(await h.render().reach(22, way.signal), false, 'drawn already, nothing more comes of it');
  h.state.stuck = true; assert.equal(h.render().visible.length, 16);
});

test('a part still on disk is loaded and not drawn, the end followed as before; none left or one refused is told; an ended search draws nothing', async t => {
  const h = tailOf(t, entries(30, 100), { hasEarlier: true, loading: false, loadEarlier: async () => { h.state.list = blocks(entries(130)); return h.state.answer; } }), way = new AbortController();
  h.state.answer = true; assert.equal(await h.render().reach(-1, way.signal), true);
  assert.deepEqual([h.render().visible.length, h.state.stuck], [16, true]);
  h.state.answer = false; assert.equal(await h.render().reach(-1, way.signal), false);
  const drawing = h.render().reach(3, way.signal); way.abort();
  assert.deepEqual([await drawing, h.render().visible.length, h.state.stuck], [false, 16, true]);
  assert.equal(await tailOf(t, entries(30)).render().reach(-1, way.signal), false);
});
