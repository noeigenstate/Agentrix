// Rules of section 11 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeed } from '../src/services/feed.js';

const code = (wanted) => (error) => error.code === wanted;
const put = (feed, key, at, value = { n: at }, more = {}) => feed.put({ key, at, value, ...more }).rev;
const listed = ({ changes }) => changes.map(({ rev, key, type }) => `${rev} ${key} ${type}`);

test('11.4 a new time to live is no change, and equal moments share a number', () => {
  const feed = createFeed({ keep: 50 });
  put(feed, 'a', 0, { n: 1 }, { ttl: 10 });
  put(feed, 'b', 0, { n: 1 }, { ttl: 10 });
  put(feed, 'c', 0, { n: 1 }, { ttl: 20 });
  assert.deepEqual(feed.patch({ key: 'a', at: 5, fields: { n: 1, m: null }, ttl: 15 }), { rev: 3, changed: false });
  assert.deepEqual(feed.tick({ at: 20 }), { rev: 5, gone: ['a', 'b', 'c'] });
  assert.deepEqual(listed(feed.changes({ after: 3 })), ['4 b gone', '5 a gone', '5 c gone']);
});

test('11.5 11.6 a batch compares with what was before it', () => {
  const feed = createFeed({ keep: 50 });
  put(feed, 'a', 0);
  const again = [{ op: 'remove', key: 'a' }, { op: 'put', key: 'a', value: { n: 0 }, expect: 1 }, { op: 'put', key: 'b', value: {} }, { op: 'remove', key: 'b', expect: 0 }];
  assert.deepEqual(feed.batch({ at: 1, steps: again }), { rev: 1, changed: false, keys: [] });
  assert.throws(() => feed.batch({ at: 9, steps: [again[1], { op: 'put', key: 'c', value: {}, expect: 3 }] }),
    (error) => error.code === 'STALE' && error.rev === 0 && error.index === 1);
  assert.throws(() => feed.batch({ at: 9, steps: [{ op: 'remove', key: 'zz' }, { op: 'put', key: 'c' }] }), (error) => error.code === 'INVALID' && !('index' in error));
  assert.equal(put(feed, 'c', 2), 2);
});

test('11.7 11.8 11.9 forgotten numbers start from everything', () => {
  const feed = createFeed({ keep: 2 });
  for (const [index, key] of ['b', 'a', 'b', 'a'].entries()) put(feed, key, index);
  assert.deepEqual(listed(feed.changes({ after: 2 })), ['3 b put', '4 a put']);
  assert.deepEqual([feed.changes({ after: 1, limit: 1 }).reset, listed(feed.changes({ after: 1, limit: 1 }))], [true, ['4 a put', '3 b put']]);
  assert.deepEqual(feed.view({ rev: 2 }).items, [{ key: 'a', rev: 2, value: { n: 1 } }, { key: 'b', rev: 1, value: { n: 0 } }]);
  assert.throws(() => feed.view({ rev: 1 }), code('GONE'));
  assert.throws(() => feed.view({ rev: 5 }), code('CONFLICT'));
  assert.deepEqual(feed.history({ key: 'a' }), [{ rev: 4, value: { n: 3 } }]);
});

test('11.9 11.10 one number is never torn apart, and what came and went is not told', () => {
  const feed = createFeed({ keep: 50 }), all = (...keys) => keys.map((key) => ({ op: 'put', key, value: {} }));
  feed.batch({ at: 0, steps: all('a', 'b', 'c') });
  feed.batch({ at: 1, steps: all('d', 'e') });
  put(feed, 'x', 2);
  feed.remove({ key: 'x', at: 3 });
  const page = (after, limit) => { const { changes, next, more } = feed.changes({ after, limit }); return [changes.length, next, more]; };
  assert.deepEqual([page(0, 1), page(0, 4), page(0, 5), page(1, 1), page(3, 9)], [[3, 1, true], [3, 1, true], [5, 4, false], [2, 4, false], [1, 4, false]]);
});

test('11.11 a reader confirms only what it was offered', () => {
  const feed = createFeed({ keep: 50 });
  for (const at of [0, 1, 2]) put(feed, `k${at}`, at);
  feed.join({ id: 'r', prefix: 'k' });
  assert.throws(() => feed.confirm({ id: 'r', rev: 1 }), code('CONFLICT'));
  feed.pull({ id: 'r', limit: 2 });
  feed.pull({ id: 'r', limit: 1 });
  feed.confirm({ id: 'r', rev: 2 });
  assert.throws(() => feed.confirm({ id: 'r', rev: 1 }), code('CONFLICT'));
  assert.equal(feed.readers()[0].behind, 1);
});
