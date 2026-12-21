const { test } = require('node:test');
const assert = require('node:assert/strict');
const { shouldStickToBottom, countNewEntries, scrollToLatest, seeEntries } = require('../src/features/reading/useStickToBottom.ts');

const metrics = (scrollTop, scrollHeight = 1000, clientHeight = 200) => ({ scrollTop, scrollHeight, clientHeight });

test('a user scrolling upward beyond 40px releases the bottom', () => {
  assert.equal(shouldStickToBottom(true, metrics(700), metrics(800), false, true), false);
});

test('a user gesture with no upward movement cannot unstick', () => {
  assert.equal(shouldStickToBottom(true, metrics(500), metrics(500), false, true), true);
  assert.equal(shouldStickToBottom(true, metrics(600), metrics(500), false, true), true);
});

test('a user within the inclusive 40px threshold remains stuck', () => {
  assert.equal(shouldStickToBottom(true, metrics(760), metrics(800), false, true), true);
  assert.equal(shouldStickToBottom(true, metrics(759), metrics(800), false, true), false);
});

test('scrolling back near the bottom re-sticks', () => {
  assert.equal(shouldStickToBottom(false, metrics(760), metrics(500), false, true), true);
});

test('scrolling down while still far from the bottom preserves reading position', () => {
  assert.equal(shouldStickToBottom(false, metrics(700), metrics(500), false, true), false);
});

test('our write in the same frame cannot release the bottom', () => {
  assert.equal(shouldStickToBottom(true, metrics(500), metrics(800), true, true), true);
});

test('smooth jump intermediate frames stay stuck outside the threshold', () => {
  for (const top of [100, 200, 400, 600, 750, 800]) {
    assert.equal(shouldStickToBottom(true, metrics(top), metrics(100), true, false), true);
  }
});

test('content growth without user input stays stuck', () => {
  assert.equal(shouldStickToBottom(true, metrics(800, 1400), metrics(800), false, false), true);
});

test('container resizing and content shrinking do not look like an upward gesture', () => {
  assert.equal(shouldStickToBottom(true, metrics(600, 1000, 300), metrics(800), false, true), true);
  assert.equal(shouldStickToBottom(true, metrics(500, 800), metrics(800), false, true), true);
});

test('scrolling up while a reply is being written releases the bottom in the same frame', () => {
  assert.equal(shouldStickToBottom(true, metrics(700, 1060), metrics(800), false, true), false);
  assert.equal(shouldStickToBottom(true, metrics(700, 1060), metrics(800), false, false), true);
});

test('an unexplained upward scroll cannot release the bottom', () => {
  assert.equal(shouldStickToBottom(true, metrics(500), metrics(800), false, false), true);
});

test('non-overflowing content and bottom overscroll count as at the bottom', () => {
  assert.equal(shouldStickToBottom(false, metrics(0, 100, 200), metrics(0), false, true), true);
  assert.equal(shouldStickToBottom(false, metrics(801), metrics(700), false, true), true);
});

test('replacing or streaming an existing entry does not count a new message', () => {
  assert.equal(countNewEntries(new Set(['a', 'b']), [{ id: 'a', text: 'updated' }, { id: 'b', done: true }]), 0);
});

test('new message count includes arrivals in a rolling list with unchanged length', () => {
  assert.equal(countNewEntries(new Set(['a', 'b', 'c']), [{ id: 'b' }, { id: 'c' }, { id: 'd' }]), 1);
});

test('message count includes multiple new IDs and ignores removals', () => {
  assert.equal(countNewEntries(new Set(['a', 'b']), [{ id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]), 3);
  assert.equal(countNewEntries(new Set(['a', 'b']), [{ id: 'b' }]), 0);
});

test('opening, resizing and following new entries use an explicit instant jump', () => {
  const writes = [], node = { scrollHeight: 1400, scrollTo: options => writes.push(options) };
  scrollToLatest(node);
  node.scrollHeight = 1800; scrollToLatest(node);
  assert.deepEqual(writes, [{ top: 1400, behavior: 'instant' }, { top: 1800, behavior: 'instant' }]);
});

test('only an explicitly requested jump animates; the next automatic jump is instant', () => {
  const writes = [], node = { scrollHeight: 1400, scrollTo: options => writes.push(options) };
  scrollToLatest(node, 'smooth'); scrollToLatest(node);
  assert.deepEqual(writes.map(write => write.behavior), ['smooth', 'instant']);
});

test('only the last entry’s words changing keeps the seen ids without a lookup; a page, an entry added or gone and one replaced are read whole', () => {
  // A set that counts the ids looked up in it.
  class Counted extends Set { has(id) { this.lookups = (this.lookups ?? 0) + 1; return super.has(id); } }
  const list = Array.from({ length: 1000 }, (_, index) => ({ id: `e${index}`, text: 'words' }));
  const seen = new Counted(list.map(entry => entry.id)), streamed = [...list.slice(0, -1), { id: 'e999', text: 'more words' }];
  assert.equal(seeEntries(seen, streamed, list), seen);
  assert.equal(seen.lookups, undefined, 'the same ids in the same places: nothing is looked up');
  const page = [{ id: 'old' }, ...streamed], added = [...streamed, { id: 'new' }], gone = streamed.slice(1);
  const swapped = streamed.map((entry, index) => index === 500 ? { id: 'x' } : entry);
  for (const [next, label] of [[page, 'an earlier page'], [added, 'a new entry'], [gone, 'an entry gone'], [swapped, 'one replaced in the middle']]) {
    const ids = seeEntries(new Counted(seen), next, streamed);
    assert.deepEqual([ids.size, next.every(entry => ids.has(entry.id))], [next.length, true], label);
  }
});

test('a protected prepend preserves the released follow state', () => {
  assert.equal(shouldStickToBottom(false, metrics(1800, 2200), metrics(600), true, false), false);
});
