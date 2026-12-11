import test from 'node:test';
import assert from 'node:assert/strict';
import { createCache } from '../src/cache.js';

test('stores, reads, deletes and evicts the least recently used entry', () => {
  const cache = createCache({ maxEntries: 2 });
  cache.set('a', 1).set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.has('b'), false);
  assert.deepEqual(cache.keys(), ['c', 'a']);
  assert.equal(cache.delete('a'), true);
  assert.equal(cache.get('a'), undefined);
});

test('entries expire by the injected clock', () => {
  let time = 1000;
  const cache = createCache({ now: () => time, defaultTtlMs: 50 });
  cache.set('k', 'v');
  time = 1049;
  assert.equal(cache.get('k'), 'v');
  time = 1050;
  assert.equal(cache.get('k'), undefined);
  assert.equal(cache.stats().expirations, 1);
});

test('getOrSet loads a missing value once', () => {
  const cache = createCache();
  let calls = 0;
  const load = () => { calls += 1; return 'loaded'; };
  assert.equal(cache.getOrSet('x', load), 'loaded');
  assert.equal(cache.getOrSet('x', load), 'loaded');
  assert.equal(calls, 1);
});
