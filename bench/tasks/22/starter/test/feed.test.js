import test from 'node:test';
import assert from 'node:assert/strict';
import { createFeed } from '../src/services/feed.js';

const code = (wanted) => (error) => error.code === wanted;

function facts() {
  const feed = createFeed({ keep: 100 });
  feed.put({ key: 'room/1', at: 10, value: { heat: 20 } });
  feed.put({ key: 'room/2', at: 20, value: { heat: 21 } });
  return feed;
}

test('every change gets the next number', () => {
  const feed = facts();
  assert.deepEqual(feed.patch({ key: 'room/1', at: 30, fields: { heat: 25, open: true } }), { rev: 3, changed: true });
  assert.deepEqual(feed.put({ key: 'room/2', at: 30, value: { heat: 21 } }), { rev: 3, changed: false });
  assert.deepEqual(feed.get({ key: 'room/1' }), { key: 'room/1', value: { heat: 25, open: true }, rev: 3, until: null });
});

test('only the latest change of a key is listed', () => {
  const feed = facts();
  feed.put({ key: 'room/1', at: 30, value: { heat: 22 } });
  feed.remove({ key: 'room/2', at: 40 });
  assert.deepEqual(feed.changes({ after: 2 }), {
    reset: false, next: 4, more: false,
    changes: [{ rev: 3, key: 'room/1', type: 'put', value: { heat: 22 } }, { rev: 4, key: 'room/2', type: 'gone', value: null }],
  });
});

test('a key with a time to live goes away by itself', () => {
  const feed = facts();
  feed.put({ key: 'room/3', at: 50, value: {}, ttl: 60 });
  assert.deepEqual(feed.tick({ at: 200 }), { rev: 4, gone: ['room/3'] });
  assert.throws(() => feed.get({ key: 'room/3' }), code('NOT_FOUND'));
});

test('a batch is one change or none', () => {
  const feed = facts();
  const step = { op: 'put', key: 'hall', value: { heat: 18 } };
  assert.deepEqual(feed.batch({ at: 30, steps: [step, { op: 'remove', key: 'room/1' }] }), { rev: 3, changed: true, keys: ['hall', 'room/1'] });
  assert.throws(() => feed.batch({ at: 40, steps: [step, { op: 'remove', key: 'room/9' }] }), (error) => error.code === 'NOT_FOUND' && error.index === 1);
});

test('a reader stays where it confirmed', () => {
  const feed = facts();
  assert.deepEqual(feed.join({ id: 'screen' }), { position: 0 });
  const { next, more } = feed.pull({ id: 'screen', limit: 1 });
  assert.deepEqual([next, more], [1, true]);
  feed.confirm({ id: 'screen', rev: 1 });
  assert.deepEqual(feed.readers(), [{ id: 'screen', prefix: '', position: 1, behind: 1, reset: false }]);
});
