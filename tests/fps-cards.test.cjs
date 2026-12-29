// Several projects replying at once on the overview: their small cards take turns drawing the new words.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const noop = () => {};
const STANDS = { dompurify: { __esModule: true, default: () => ({}) }, './useLongMarkdown': {}, './markdown-escape': {}, './i18n': { t: text => text }, './PathText': {},
  './reading-paths': { FILE_POSITION: /^$/ }, './markdown-diagram.ts': {}, './code-paint.ts': {}, './reply-lead.ts': {} };

// An overview of `count` small cards, each with a reply being written, whose frames and observers run when told.
function overview(t, count) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  // The page's own clock goes on with the timers; the computer's (Date) can be set back by a test.
  const clock = Date.now, shell = {}, views = [];
  t.mock.method(performance, 'now', () => clock());
  const page = { focus: false, frames: [], views: null, openings: null, fails: null, errors: [] };
  stubGlobals(t, { window: {}, reportError: error => page.errors.push(error.message), requestAnimationFrame: run => page.frames.push(run), cancelAnimationFrame: id => { page.frames[id - 1] = noop; },
    IntersectionObserver: class { constructor(seen) { this.seen = seen; this.cards = new Set(); page.views = this; } observe(card) { this.cards.add(card); }
      unobserve(card) { this.cards.delete(card); } disconnect() { page.views = null; } },
    MutationObserver: class { constructor(changed) { this.changed = changed; this.targets = new Map(); page.openings = this; }
      observe(target, { attributeFilter }) { this.targets.set(target, attributeFilter[0]); } disconnect() { page.openings = null; } } });
  const turns = require('../src/features/reading/card-turns.ts');
  const cards = Array.from({ length: count }, (_, index) => {
    const slot = { style: { display: '' } }, card = {};
    const closest = name => name === '.reading-scroll' ? card : name === '.project-slot' ? slot : name === '.app-shell' ? shell
      : name === '.focus-mode' ? page.focus && {} || null : name === '.app-shell:not(.focus-mode) .project-slot' ? page.focus ? null : slot : assert.fail(name);
    Object.assign(card, { closest });
    // A reply in the card, named as its drawings are: gives what writes it.
    const reply = name => {
      const view = hookHarness('src/features/reading/Markdown.tsx', { ...STANDS, './card-turns.ts': turns }, {},
        () => { drawn.push(name); if (page.fails === name) throw new Error(`card ${name}`); });
      views.push(view);
      const box = { current: { closest } };
      return (text, growing = true) => view.render('usePaced', text, growing, box).result;
    };
    return { slot, card, reply, write: reply(index) };
  });
  const drawn = [];
  stubGlobals(t, {}, () => { for (const view of views) view.dispose(); });
  const frame = () => { drawn.length = 0; for (const run of page.frames.splice(0)) run(); return [...drawn]; };
  // Every card has first words on the page, and newer ones waiting.
  const writeAll = text => cards.map(({ write }) => write(text));
  // One commit that opens a project (its index), or shows only the cards given; the observer is told of what it watches, and what that draws is returned.
  const show = (shown, focus = false) => {
    const was = [page.focus, ...cards.map(({ slot }) => slot.style.display)];
    page.focus = focus;
    cards.forEach(({ slot }, index) => { slot.style.display = shown.includes(index) ? '' : 'none'; });
    const changes = [...was[0] === focus ? [] : [{ target: shell, attributeName: 'class', oldValue: null }],
      ...cards.flatMap(({ slot }, index) => slot.style.display === was[index + 1] ? []
        : [{ target: slot, attributeName: 'style', oldValue: was[index + 1] && 'display: none;' }])];
    const told = changes.filter(({ target, attributeName }) => page.openings.targets.get(target) === attributeName);
    drawn.length = 0;
    if (told.length) page.openings.changed(told);
    return [...drawn];
  };
  return { page, cards, drawn, frame, writeAll, show, pass: ms => t.mock.timers.tick(ms), setBack: ms => t.mock.method(Date, 'now', () => clock() - ms) };
}

test('six small cards draw one in each frame, each card at most once in 0.2 s, and the one that waited longest goes first', t => {
  const h = overview(t, 6);
  assert.deepEqual(h.writeAll('a'), Array(6).fill('a'), 'the first words are drawn at once');
  h.pass(20); assert.deepEqual(h.writeAll('ab'), Array(6).fill('a'));
  h.pass(179); assert.equal(h.page.frames.length, 0, 'no frame is asked for while no turn has come');
  h.pass(1);
  const order = [];
  for (let step = 0; step < 6; step++) { const drew = h.frame(); assert.equal(drew.length, 1); order.push(...drew); h.pass(4); }
  assert.deepEqual(order.toSorted(), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(h.writeAll('abc'), Array(6).fill('ab'));
  h.pass(176); assert.deepEqual(h.frame(), [order[0]], 'then they are apart, in the same order'); assert.deepEqual(h.frame(), []);
});

test('where frames are few two cards go together, never more', t => {
  const h = overview(t, 6);
  h.writeAll('a'); h.writeAll('ab'); h.pass(200); h.pass(60);
  assert.deepEqual([h.frame().length, h.frame().length, h.frame().length, h.frame().length], [2, 2, 2, 0]);
});

test('the end of a reply is drawn in the render that brings it, and with no reply left nothing is watched, timed or drawn', t => {
  const h = overview(t, 2);
  h.writeAll('a'); h.writeAll('ab');
  assert.equal(h.page.views.cards.size, 2);
  assert.equal(h.cards[0].write('abc.', false), 'abc.');
  h.pass(200); assert.deepEqual(h.frame(), [1]);
  assert.equal(h.cards[1].write('abc.', false), 'abc.');
  h.pass(1000);
  assert.deepEqual([h.page.views, h.page.openings, h.page.frames.length], [null, null, 0]);
});

test('a card out of view draws nothing until it shows, then all it has, once', t => {
  const h = overview(t, 2), [near, far] = h.cards;
  h.writeAll('a'); h.writeAll('ab');
  h.page.views.seen([{ target: far.card, isIntersecting: false }]);
  h.pass(200); assert.deepEqual(h.frame(), [0]);
  near.write('ab');
  for (const text of ['abc', 'abcd']) { far.write(text); h.pass(200); assert.deepEqual([h.frame(), h.page.frames.length], [[], 0]); }
  h.page.views.seen([{ target: far.card, isIntersecting: true }]);
  h.pass(0); assert.deepEqual(h.frame(), [1]);
  assert.equal(far.write('abcd'), 'abcd'); h.pass(200); assert.deepEqual(h.frame(), []);
});

test('an opened card has all its words at once, before a frame is drawn; the cards behind it draw none; opened, it is on no turn', t => {
  const h = overview(t, 3);
  h.writeAll('a'); h.writeAll('ab'); h.pass(10);
  assert.deepEqual([h.show([1], true), h.page.frames.length], [[1], 0]);
  h.pass(200); assert.deepEqual(h.frame(), []);
  h.drawn.length = 0; assert.equal(h.cards[1].write('abc'), 'abc', 'its pace has passed: drawn as they come');
  assert.equal(h.cards[1].write('abcd'), 'abc'); h.pass(100); assert.equal(h.cards[1].write('abcd'), 'abcd');
});

test('a computer’s clock that is set back holds up no card, small or opened', t => {
  const h = overview(t, 2), [small, big] = h.cards;
  h.writeAll('a'); h.setBack(3_600_000); h.writeAll('ab');
  h.pass(200); assert.deepEqual([h.frame(), h.frame()], [[0], [1]]);
  h.show([1], true); big.write('ab'); h.setBack(7_200_000); big.write('abc');
  h.pass(100); assert.equal(big.write('abc'), 'abc');
  h.show([0, 1]); small.write('ab'); small.write('abc'); h.pass(200); assert.deepEqual(h.frame(), [0]);
});

test('a card whose drawing throws has its error reported, and every other card still gets its turn', t => {
  const h = overview(t, 4);
  h.writeAll('a'); h.writeAll('ab'); h.page.fails = 0; h.pass(260);
  assert.deepEqual([h.frame(), h.frame(), h.page.errors], [[0, 1], [2, 3], ['card 0']]);
});

test('two replies in one card: the first to end leaves the card watched for the other, the last one leaves nothing', t => {
  const h = overview(t, 1), [{ card, write, reply }] = h.cards, other = reply('other');
  for (const text of ['a', 'ab']) { write(text); other(text); }
  h.page.views.seen([{ target: card, isIntersecting: false }]);
  write('ab.', false); h.pass(200); assert.deepEqual(h.frame(), []);
  h.page.views.seen([{ target: card, isIntersecting: true }]);
  h.pass(0); assert.deepEqual(h.frame(), ['other']);
  other('ab'); other('abc'); assert.deepEqual(h.show([0], true), ['other'], 'and it is still told that it is opened');
  other('abc.', false); assert.deepEqual([h.page.views, h.page.openings], [null, null]);
});

test('from one opened project straight to another, or back from a search, a card has all its words before a frame; as a project is closed they take turns', t => {
  const h = overview(t, 3);
  h.writeAll('a'); h.writeAll('ab');
  assert.deepEqual([h.show([0], true), h.show([1], true)], [[0], [1]]);
  h.pass(200); assert.deepEqual([h.show([0, 1, 2]), h.frame()], [[], [2]]);
  h.writeAll('ab'); h.show([0]); h.writeAll('abc'); h.page.views.seen(h.cards.slice(1).map(({ card }) => ({ target: card, isIntersecting: false })));
  assert.deepEqual(h.show([0, 1, 2]), [1, 2], 'the one the search did not hide keeps its pace');
});

// The replies that end, on a page whose observers of their blocks (looks) are told by hand which are in view.
function ends(t) {
  const frames = [], looks = [], quiet = new Set(), noted = [];
  stubGlobals(t, { requestAnimationFrame: run => frames.push(run), cancelAnimationFrame: noop, IntersectionObserver: class {
    constructor(seen, { root }) { this.targets = []; if (root === 'bad') throw new Error('no view'); looks.push(() => seen(this.targets.map(target => ({ target, isIntersecting: target.near })))); }
    observe(target) { this.targets.push(target); } disconnect() {} } });
  const { brighten } = require('../src/features/reading/quiet-ink.ts');
  const element = (name, near) => ({ near, setAttribute: () => quiet.add(name), removeAttribute: () => quiet.delete(name), getElementsByTagName: () => [],
    getBoundingClientRect: () => { noted.push(name); return { top: 0, bottom: 0 }; } });
  const end = (name, view = 'view') => brighten({ ...element(name, true), children: [element(`${name} in view`, true), element(`${name} above`, false)], closest: () => view });
  return { frames, looks, quiet, noted, end };
}

test('a reply whose view cannot be watched takes the answer’s ink all the same, and so do those after it', t => {
  const { frames, looks, quiet, end } = ends(t), stops = [end('bad', 'bad'), end('good')];
  assert.throws(frames.shift(), /no view/);
  assert.deepEqual([[...quiet], frames.length], [['good'], 1]);
  frames.shift()(); looks.shift()(); assert.deepEqual([...quiet], ['good above']);
  for (const stop of stops) stop();
});

test('replies that end together take the answer’s ink one in each frame, and none has the layout read: the browser tells which blocks are in view', t => {
  const { frames, looks, quiet, noted, end } = ends(t), names = ['a', 'b', 'c'], stops = names.map(name => end(name));
  for (const [index, name] of names.entries()) {
    const run = frames.shift(); run();
    assert.equal(looks.length, 1, 'one reply in a frame');
    looks.shift()();
    assert.deepEqual([quiet.has(name), quiet.has(`${name} in view`), quiet.has(`${name} above`)], [false, false, true]);
    assert.deepEqual(names.slice(index + 1).filter(next => !quiet.has(next)), []);
    // The next reply's frame was asked for first; the blocks out of view follow in frames of their own (spread).
    frames.splice(1);
  }
  assert.deepEqual(noted, [], 'no place is read');
  for (const stop of stops) stop();
  assert.equal(quiet.size, 0);
});

test('several blocks that come together appear from under one sheet of the conversation’s ground, so one element fades and not each block', t => {
  const played = [], observed = [], root = { dataset: { motion: 'smooth' } };
  stubGlobals(t, { window: {}, document: { documentElement: root }, ResizeObserver: class { constructor(run) { this.run = run; } observe() { observed.push(this.run); } disconnect() {} } });
  const { fadeIn, FADE } = hookHarness('src/features/reading/Markdown.tsx', STANDS).load('src/features/reading/Markdown.tsx');
  const box = (name, top) => ({ getBoundingClientRect: () => ({ top, bottom: top + 50 }), animate: (frames, timing) => { const made = { cancel: () => played.push(['cancel', name]) };
    played.push([name, frames, timing]); return made; } });
  const transform = 'translateY(60px)', reply = { ...box('reply', 20), childElementCount: 3, children: [box('a', 20), box('b', 80), box('c', 140)], dataset: {},
    closest: name => name === '.reading-view' ? {} : { getBoundingClientRect: () => ({ top: 0, bottom: 400 }) } };
  fadeIn(reply, 1); observed.pop()();
  assert.deepEqual(played, [['reply', [{ opacity: 1, transform }, { opacity: 0, transform }], { ...FADE, pseudoElement: '::after' }]], 'from the first new block down');
  assert.deepEqual(reply.dataset, { fresh: '' });
  fadeIn(reply, 1); observed.pop()();
  assert.equal(played.filter(([name]) => name === 'cancel').length, 1, 'one sheet at a time');
  const sheet = readCss('src/features/reading/reading-motion.css');
  assertRule(sheet, '.reading-markdown[data-fresh]::after', { background: 'var(--reading-surface)', position: 'absolute', 'pointer-events': 'none', opacity: '0' });
});
