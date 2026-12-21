const { test } = require('node:test');
const assert = require('node:assert/strict');
const { blocks, blockId, conversationTurns, visibleTail, prependScrollTop, VISIBLE_TAIL_PAGE } = require('../src/features/reading/useVisibleTail.ts');
const en = require('../electron/locales/en.json');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const message = id => ({ id: String(id), role: 'assistant', text: 'message', at: 0 });
const messages = count => Array.from({ length: count }, (_, index) => message(index));

test('an empty or short history keeps all blocks without an earlier button', () => {
  for (const count of [0, 1, 39, 40]) {
    const grouped = blocks(messages(count)), tail = visibleTail(grouped);
    assert.deepEqual(tail, { visible: grouped, earlier: 0 });
  }
});

test('opening a capped history renders exactly the last 40 blocks', () => {
  const tail = visibleTail(blocks(messages(400)));
  assert.equal(tail.visible.length, VISIBLE_TAIL_PAGE);
  assert.equal(tail.earlier, 360);
  assert.equal(blockId(tail.visible[0]), '360');
  assert.equal(blockId(tail.visible.at(-1)), '399');
});

test('each earlier page adds 40 blocks and the final page clamps to the start', () => {
  const grouped = blocks(messages(95));
  assert.deepEqual([40, 80, 120].map(count => visibleTail(grouped, count).earlier), [55, 15, 0]);
  assert.deepEqual([40, 80, 120].map(count => visibleTail(grouped, count).visible.length), [40, 80, 95]);
});

test('consecutive tools remain whole and count as one block', () => {
  const entries = [...messages(42), ...Array.from({ length: 80 }, (_, index) => ({ id: 'tool' + index, role: 'tool', at: 0 })), message('last')];
  const grouped = blocks(entries), tail = visibleTail(grouped);
  assert.equal(grouped.length, 44);
  assert.equal(tail.earlier, 4);
  assert.equal(tail.visible.at(-2).entries.length, 80);
  assert.equal(blockId(tail.visible.at(-2)), 'tool0');
  assert.deepEqual(entries.length, 123, 'grouping does not mutate the source');
});

test('messages separate tool groups and keep stable entry keys', () => {
  const entries = [{ id: 't1', role: 'tool' }, message('a'), { id: 't2', role: 'tool' }];
  assert.deepEqual(blocks(entries).map(blockId), ['t1', 'a', 't2']);
});

const user = id => ({ id, role: 'user', text: 'prompt', at: 1000 });
const tool = id => ({ id, role: 'tool', at: 2000 });
const turnIds = turns => turns.map(turn => turn.kind === 'user' ? turn.entry.id : turn.blocks.flatMap(block => block.kind === 'tools' ? block.entries.map(entry => entry.id) : [block.entry.id]));

test('leading tools, multiple replies and interleaved tool groups share one agent parent in source order', () => {
  const entries = [tool('t1'), tool('t2'), message('a1'), message('a2'), tool('t3'), message('a3')];
  const original = structuredClone(entries), turns = conversationTurns(blocks(entries));
  assert.deepEqual(turnIds(turns), [['t1', 't2', 'a1', 'a2', 't3', 'a3']]);
  assert.equal(turns[0].id, 't1'); assert.equal(turns[0].at, 2000);
  assert.deepEqual(turns[0].blocks.map(block => block.kind), ['tools', 'message', 'message', 'tools', 'message']);
  assert.deepEqual(entries, original);
});

test('user messages always break agent turns, including consecutive users and tools-only turns', () => {
  const turns = conversationTurns(blocks([user('u1'), tool('t1'), tool('t2'), user('u2'), user('u3'), message('a'), tool('t3'), user('u4')]));
  assert.deepEqual(turnIds(turns), ['u1', ['t1', 't2'], 'u2', 'u3', ['a', 't3'], 'u4']);
  assert.deepEqual(conversationTurns([]), []);
  assert.deepEqual(turnIds(conversationTurns(blocks([tool('only')]))), [['only']]);
});

test('a tail sliced inside an agent turn retains its parent identity and time without rendering hidden blocks', () => {
  const grouped = blocks([tool('leading'), ...messages(100)]), tail = visibleTail(grouped);
  const turns = conversationTurns(grouped, tail.earlier), earlier = conversationTurns(grouped, visibleTail(grouped, 80).earlier);
  assert.equal(tail.earlier, 61);
  assert.equal(turns.length, 1); assert.equal(turns[0].blocks.length, 40);
  assert.equal(turns[0].id, 'leading'); assert.equal(turns[0].at, 2000);
  assert.equal(blockId(turns[0].blocks[0]), '60');
  assert.equal(earlier[0].id, turns[0].id); assert.equal(earlier[0].at, turns[0].at);
  assert.equal(earlier[0].blocks.length, 80);
  assert.equal(earlier[0].blocks.at(-1), turns[0].blocks.at(-1), 'tool/message blocks keep their identity on prepend');
});

test('anchored grouped tails retain visible content as the current turn grows and keep later users separate', () => {
  const grouped = blocks([user('u1'), ...messages(100), tool('last'), user('u2'), tool('next')]);
  const tail = visibleTail(grouped, 40, block => blockId(block) === '60');
  const turns = conversationTurns(grouped, tail.earlier);
  assert.equal(blockId(turns[0].blocks[0]), '60'); assert.equal(turns[0].id, '0');
  assert.deepEqual(turnIds(turns).slice(1), ['u2', ['next']]);
  assert.equal(turns[0].blocks.at(-1).id, 'last');
});

test('a scrolled-up reader retains the first visible block as new entries arrive', () => {
  const grouped = blocks(messages(102));
  const tail = visibleTail(grouped, 40, block => blockId(block) === '60');
  assert.equal(tail.visible.length, 42);
  assert.equal(blockId(tail.visible[0]), '60');
  assert.equal(blockId(visibleTail(grouped).visible[0]), '62', 'a stuck reader follows the rolling tail');
});

test('an anchor survives removal of earlier entries from the capped log', () => {
  const grouped = blocks(messages(400).slice(2).concat(message(400), message(401)));
  assert.equal(blockId(visibleTail(grouped, 40, block => blockId(block) === '360').visible[0]), '360');
  assert.equal(visibleTail(grouped, 40, block => blockId(block) === 'removed').earlier, 360);
});

test('prepending compensates the scroll position by the actual added height', () => {
  assert.equal(prependScrollTop(320, 1200, 2400), 1520);
  assert.equal(prependScrollTop(0, 1200, 1180), -20, 'removing the final earlier button is included in measured layout');
});

test('the earlier button has an English translation with the same count placeholder', () => {
  assert.equal(en['显示更早的对话（{count}）'], 'Show earlier conversation ({count})');
});

test('an agent turn knows when the message that opened it was sent, a hidden wake-up or one before the window included, and keeps its own id and time', () => {
  const at = (entry, time) => ({ ...entry, at: time });
  const entries = [at(message('lead-first'), 500), at(user('u1'), 1000), at(tool('t1'), 3000), at(message('a1'), 3000),
    { id: 'wake', role: 'user', internal: true, text: 'wake up', at: 4000 }, at(message('a2'), 5000)];
  const turns = conversationTurns(blocks(entries, true), 0, undefined, true).filter(turn => turn.kind === 'agent');
  assert.deepEqual(turns.map(turn => [turn.id, turn.at, turn.openedAt]), [['lead-first', 500, undefined], ['t1', 3000, 1000], ['a2', 5000, 4000]],
    'the first turn had no opener; the wake-up main hides still opens its turn');
  const grouped = blocks(entries, true), windowed = conversationTurns(grouped, grouped.findIndex(block => blockId(block) === 'a1'), undefined, true);
  assert.deepEqual(windowed.filter(turn => turn.kind === 'agent').map(turn => [turn.id, turn.openedAt]), [['t1', 1000], ['a2', 4000]],
    'an opener above the window still dates the turn shown below it');
});

// A reader scrolled back who has asked for an earlier page. The page keeps a mutation's records until a commit takes them or they are delivered.
function scrolledBack(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = Object.fromEntries(['MutationObserver', 'ResizeObserver'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const watchers = [], resizes = [];
  globalThis.MutationObserver = class {
    constructor(callback) { Object.assign(this, { callback, queue: [], on: false }); watchers.push(this); }
    observe() { this.on = true; } disconnect() { this.on = false; } takeRecords() { return this.queue.splice(0); }
  };
  globalThis.ResizeObserver = class { constructor(callback) { resizes.push(callback); } observe() {} disconnect() {} };
  let position = 300, measured = 0, scrolled = 0;
  // compareDocumentPosition from the anchor: 10 for a node that holds it, else 2 before it and 4 after it.
  const anchor = { place: 10, isConnected: true, compareDocumentPosition: other => other.holds ? 10 : other.place < 10 ? 2 : 4,
    getBoundingClientRect: () => { measured++; return { top: position - node.scrollTop, bottom: position - node.scrollTop + 30 }; } };
  const node = { scrollTop: 150, scrollHeight: 1000, firstElementChild: {}, getBoundingClientRect: () => ({ top: 0 }), querySelectorAll: () => [anchor],
    scrollTo({ top }) { scrolled++; this.scrollTop = top; }, addEventListener() {}, removeEventListener() {} };
  const h = hookHarness('src/features/reading/useVisibleTail.ts');
  t.after(() => {
    h.dispose();
    for (const [key, descriptor] of Object.entries(saved)) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  });
  const render = () => h.render('useVisibleTail', blocks(messages(100)), 'session', { current: node }, false, () => {}).result;
  const feed = { holds: true }, turn = { holds: true, contains: other => other === anchor };
  const change = (target, extra) => ({ type: 'characterData', target, addedNodes: [], ...extra });
  render().showEarlier();
  const prepended = change(feed, { type: 'childList', previousSibling: null });
  const watching = () => watchers.some(watcher => watcher.on), mutate = (...records) => watchers.forEach(watcher => watcher.on && watcher.queue.push(...records));
  const grow = (amount, total = amount) => { position += amount; node.scrollHeight += total; };
  mutate(prepended); grow(600); render();
  return {
    render, mutate, grow, watching, y: () => position - node.scrollTop, counts: () => ({ measured, scrolled }),
    deliver: () => watchers.forEach(watcher => { const records = watcher.queue.splice(0); if (watcher.on && records.length) watcher.callback(records); }),
    resize: () => resizes.forEach(callback => callback()),
    // Text streaming in below the view, a new turn after the anchor's, and Markdown above it.
    below: change({ place: 20 }), newTurn: change(feed, { type: 'childList', previousSibling: turn }), above: change({ place: 5 }),
  };
}

test('a reply streaming in below the anchor neither measures nor moves the view; a change above it is measured once per commit, before paint', t => {
  const h = scrolledBack(t);
  assert.equal(h.y(), 150, 'the page that landed above is compensated');
  const start = h.counts();
  for (let chunk = 0; chunk < 3; chunk++) { h.mutate(h.below, h.newTurn); h.render(); h.mutate(h.below); h.deliver(); }
  assert.deepEqual(h.counts(), start, 'commits and child-only deliveries behind the anchor read no layout and scroll nothing');
  h.grow(-460, 0); h.mutate(h.above, h.below); h.render(); h.deliver();
  assert.deepEqual([h.y(), h.counts().measured], [150, start.measured + 1], 'Markdown above moves the anchor back in the commit, and its delivery measures it no more');
  h.grow(240); h.resize();
  assert.equal(h.y(), 150, 'a picture loading above is still compensated in the resize delivery');
});

test('a reply streaming in below does not hold the anchor past the quiet time after the page settles', t => {
  const h = scrolledBack(t);
  for (let tick = 0; tick < 4; tick++) { t.mock.timers.tick(100); h.mutate(h.below); h.deliver(); }
  assert.equal(h.watching(), false, 'released 300 ms after the page settled, though the reply went on');
});

test('the main window counts the messages it shows: steps between them come along uncounted', () => {
  const { shownBlock, INITIAL_VISIBLE } = require('../src/features/reading/useVisibleTail.ts');
  const entries = Array.from({ length: 300 }, (_, index) => index % 3 === 2 ? tool('t' + index) : message(index));
  const grouped = blocks(entries), tail = visibleTail(grouped, INITIAL_VISIBLE, undefined, shownBlock);
  assert.equal(tail.visible.filter(shownBlock).length, 16, 'about two screens of messages');
  assert.ok(tail.visible.length < 30, 'not the whole history');
  assert.equal(blockId(tail.visible.at(-1)), 't299');
  assert.deepEqual(visibleTail(blocks(messages(5)), INITIAL_VISIBLE, undefined, shownBlock), { visible: blocks(messages(5)), earlier: 0 }, 'a short history is whole');
  assert.equal(visibleTail(grouped, 16, block => blockId(block) === '30', shownBlock).earlier, grouped.findIndex(block => blockId(block) === '30'), 'an anchor still wins');
});
