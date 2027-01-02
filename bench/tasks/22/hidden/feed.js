import assert from 'node:assert/strict';
import { play, refusal, refused, same, service } from './kit.js';
import { createFeed as createModel } from './models/feed.js';

const point = service('feed', 'createFeed');
const KEYS = ['a/1', 'a/2', 'ab', 'b'], NAMES = ['x', 'y', 'z'], READERS = ['r', 's'];
const value = (r) => Object.fromEntries(r.some(NAMES, 0, 2).map((name) => [name, r.pick([0, 1, 'one', true])]));
const ttl = (r, share = 0.3) => (r.chance(share) ? { ttl: r.pick([10, 20, 30, null]) } : {});
const expect = (r) => (r.chance(0.15) ? { expect: r.int(0, 8) } : {});
const fields = (r) => Object.fromEntries(r.some(NAMES, 1, 2).map((name) => [name, r.pick([0, 1, null])]));
const prefix = (r) => (r.chance(0.5) ? { prefix: r.pick(['a', 'a/', 'b', 'c']) } : {});
const limit = (r) => (r.chance(0.7) ? { limit: r.int(1, 3) } : {});
const WRITES = {
  put: (r) => ({ key: r.pick(KEYS), value: value(r), ...ttl(r), ...expect(r) }),
  patch: (r) => ({ key: r.pick(KEYS), fields: fields(r), ...ttl(r), ...expect(r) }),
  remove: (r) => ({ key: r.pick(KEYS), ...expect(r) }),
};
const CALLS = {
  ...Object.fromEntries(Object.entries(WRITES).map(([name, make]) => [name, (r, { at }) => ({ ...make(r), at })])),
  batch: (r, { at }) => ({ at, steps: r.times(r.int(1, 4), () => { const op = r.weighed({ put: 3, patch: 1, remove: 1 }); return { op, ...WRITES[op](r) }; }) }),
  tick: (r, { at }) => ({ at }),
  join: (r) => ({ id: r.pick(READERS), ...prefix(r), ...(r.chance(0.5) && { from: r.pick(['start', 'now']) }) }),
  pull: (r) => ({ id: r.pick(READERS), ...limit(r) }),
  confirm: (r, { revs }) => ({ id: r.pick(READERS), rev: r.int(0, revs) }),
  leave: (r) => ({ id: r.pick(READERS) }),
};
const ASKS = {
  get: (r) => ({ key: r.pick(KEYS) }),
  view: (r, { revs }) => ({ ...(r.chance(0.6) && { rev: r.int(Math.max(0, revs - 9), revs) }), ...prefix(r) }),
  history: (r) => ({ key: r.pick(KEYS) }),
  changes: (r, { revs }) => ({ after: r.int(Math.max(0, revs - 9), revs), ...limit(r), ...prefix(r) }),
  readers: () => ({}),
};
// revs is a guess at the current number from the calls so far, good enough to ask near it.
function story(r, weights, asks) {
  const calls = [], now = { at: 0, revs: 0 };
  for (let nth = 0; nth < 40; nth += 1) {
    const name = r.weighed(weights);
    now.at += r.pick([0, 0, 5, 10, 10, 20]);
    if (Object.hasOwn(WRITES, name) || name === 'batch') now.revs += Number(r.chance(0.8));
    calls.push([name, CALLS[name](r, now)], ...(nth % 2 ? [] : asks.map((ask) => [ask, ASKS[ask](r, now)])));
  }
  return calls;
}
function tell(create, stories, weights, asks, more) {
  stories((r, note) => {
    const keep = r.pick([1, 3, 5, 100]);
    play(create({ keep }), createModel({ keep }), story(r, weights, asks), note, more);
  });
}
const many = (count, one = 1) => Object.fromEntries(Array.from({ length: count }, (_, nth) => [`n${nth}`, one]));
const brief = ({ reset, changes, next, more }) => `${changes.map(({ rev, key, type }) => `${rev} ${key} ${type}`).join(', ')} -> ${next}${more ? ' more' : ''}${reset ? ' reset' : ''}`;

point('[1.5, 11.1, 11.2, 11.3, 11.4, 11.5] a number for every real change, and keys that go at their time', ({ create, stories }) => {
  const feed = create({ keep: 50 }), put = (key, at, content, more) => Object.values(feed.put({ key, at, value: content, ...more })).join(' '), until = (key) => feed.get({ key }).until;
  assert.deepEqual([put('a', 0, { x: 1, y: 'q' }, { ttl: 10 }), put('a', 5, { y: 'q', x: 1 }, { ttl: 20 }), until('a')], ['1 true', '1 false', 25]);
  assert.deepEqual([put('b', 5, {}, { ttl: 20 }), put('c', 5, { x: 1 }, { ttl: 5 }), put('c', 6, { x: 1 }), until('c')], ['2 true', '3 true', '3 false', null]);
  const patch = (key, at, change, more) => Object.values(feed.patch({ key, at, fields: change, ...more })).join(' ');
  assert.deepEqual([patch('c', 7, { none: null }, { ttl: 30 }), patch('c', 8, { x: null, z: true }), until('c'), patch('c', 9, { z: true }, { ttl: null }), until('c')],
    ['3 false', '4 true', 37, '4 false', null]);
  const stale = refusal(() => feed.put({ key: 'c', at: 99, value: {}, expect: 3 }));
  assert.deepEqual([stale.code, stale.rev], ['STALE', 4]);
  refused('NOT_FOUND', () => patch('b', 25, { x: 1 }, { expect: 7 }), () => feed.remove({ key: 'none', at: 25 }));
  assert.deepEqual(feed.tick({ at: 25 }), { rev: 5, gone: ['a', 'b'] });
  assert.deepEqual([refusal(() => feed.remove({ key: 'c', at: 30, expect: 0 })).rev, refusal(() => put('a', 30, {}, { expect: 5 })).rev, put('a', 30, {}, { expect: 0 })], [4, 0, '6 true']);
  put('full', 31, many(30));
  refused('LIMIT', () => patch('full', 32, { more: 1 }));
  assert.equal(patch('full', 32, { more: 1, n0: null }), '8 true');
  refused('STALE', () => patch('full', 33, { extra: 1 }, { expect: 7 }));
  refused('LATE', () => patch('none', 31, { x: 1 }));
  refused('INVALID', () => put('a', 33, many(31)), () => patch('a', 33, {}), () => put('A', 33, {}), () => put('a', 33, { x: null }), () => put('a', 33, { x: 1.5 }),
    () => put('a', 33, {}, { ttl: 0 }), () => create({ keep: 0 }), () => create());
  put('a', 40, {}, { ttl: 5 });
  put('full', 40, {}, { ttl: 10 });
  assert.deepEqual(feed.put({ key: 'z', at: 60, value: {} }), { rev: 12, changed: true });
  tell(create, stories, { put: 5, patch: 3, remove: 1, tick: 1 }, ['get', 'view']);
});

point('[1.3, 1.8, 11.5, 11.6] a batch sees its own steps, counts as one change against what was before, or does nothing', ({ create, stories }) => {
  const feed = create({ keep: 50 }), put = (key, content, more) => ({ op: 'put', key, value: content, ...more }), patch = (key, change, more) => ({ op: 'patch', key,
    fields: change, ...more }), drop = (key, more) => ({ op: 'remove', key, ...more });
  const batch = (at, ...steps) => { const { rev, changed, keys } = feed.batch({ at, steps }); return `${rev} ${changed} ${keys}`; };
  assert.equal(batch(0, put('b', { x: 1 }), put('a', {}), patch('a', { y: 2 }), put('c', {}), drop('c')), '1 true a,b');
  assert.equal(batch(5, drop('a'), put('a', { y: 2 }, { ttl: 10, expect: 1 }), patch('b', { x: 2 }), patch('b', { x: 1 })), '1 false ');
  same(feed.get({ key: 'a' }), { key: 'a', value: { y: 2 }, rev: 1, until: 15 });
  const wrong = (...steps) => { const { code, index, rev } = refusal(() => batch(20, ...steps)); return [code, index, rev ?? null]; };
  assert.deepEqual(wrong(put('b', { x: 9 }), drop('b', { expect: 1 }), patch('b', { x: 1 }), drop('none')), ['NOT_FOUND', 2, null]);
  assert.deepEqual(wrong(put('a', {}, { expect: 0 }), put('b', {}, { expect: 2 }), patch('none', {})), ['INVALID', undefined, null]);
  assert.deepEqual(wrong(put('a', {}, { expect: 0 }), put('b', {}, { expect: 2 }), drop('none')), ['STALE', 1, 1]);
  assert.deepEqual(wrong(put('b', many(30)), patch('b', { y: 1 })), ['LIMIT', 1, null]);
  assert.deepEqual([feed.get({ key: 'a' }).rev, feed.view().rev], [1, 1]);
  assert.equal(batch(20, patch('b', { x: 3 }), put('a', { y: 2 })), '3 true a,b');
  assert.deepEqual(feed.history({ key: 'a' }).map(({ rev, value: content }) => [rev, content]), [[1, { y: 2 }], [2, null], [3, { y: 2 }]]);
  refused('INVALID', () => batch(21), () => batch(21, { op: 'put', key: 'a', at: 21, value: {} }), () => batch(21, { op: 'add', key: 'a' }), () => batch(21, { op: 'remove', key: 'a', ttl: 5 }));
  tell(create, stories, { batch: 7, put: 1, tick: 1 }, ['get', 'view', 'history'], { wrecking: true });
});

point('[11.7, 11.8, 11.9, 11.10] the board as it was, and the changes since, page by page, as long as they are remembered', ({ create, stories }) => {
  const feed = create({ keep: 4 }), batch = (...keys) => feed.batch({ at: 0, steps: keys.map((key) => ({ op: 'put', key, value: { n: feed.view().rev } })) });
  batch('b', 'a', 'd');
  batch('c');
  feed.remove({ key: 'd', at: 0 });
  batch('a', 'ab');
  const since = (after, more) => brief(feed.changes({ after, ...more }));
  assert.deepEqual([since(0), since(1), since(1, { limit: 1 }), since(1, { limit: 3 })],
    ['1 b put, 2 c put, 4 a put, 4 ab put -> 4', '2 c put, 3 d gone, 4 a put, 4 ab put -> 4', '2 c put -> 2 more', '2 c put, 3 d gone -> 3 more']);
  assert.deepEqual([since(3, { limit: 1 }), since(1, { limit: 1, prefix: 'a' }), since(4), since(0, { limit: 1, prefix: 'd' })], ['4 a put, 4 ab put -> 4',
    '4 a put, 4 ab put -> 4', ' -> 4', ' -> 4']);
  feed.put({ key: 'd', at: 0, value: { n: 0 } });
  assert.deepEqual([since(1), since(2), since(0, { limit: 1 }), since(0, { prefix: 'a' })],
    ['2 c put, 4 a put, 4 ab put, 5 d put -> 5', '4 a put, 4 ab put, 5 d put -> 5', '4 a put, 4 ab put, 1 b put, 2 c put, 5 d put -> 5 reset', '4 a put, 4 ab put -> 5 reset']);
  assert.deepEqual([feed.history({ key: 'd' }).map(({ rev, value: content }) => [rev, content]), feed.history({ key: 'b' }), feed.history({ key: 'none' })], [[[3, null], [5, { n: 0 }]], [], []]);
  same(feed.view({ rev: 3, prefix: 'a' }), { rev: 3, items: [{ key: 'a', rev: 1, value: { n: 0 } }] });
  assert.deepEqual(feed.view({ rev: 1 }).items.map(({ key }) => key), ['a', 'b', 'd']);
  refused('GONE', () => feed.view({ rev: 0 }));
  refused('CONFLICT', () => feed.view({ rev: 6 }), () => since(6));
  refused('INVALID', () => since(-1), () => feed.changes(), () => since(0, { limit: 0 }), () => feed.view({ rev: null }));
  tell(create, stories, { put: 4, batch: 3, remove: 2, patch: 1 }, ['view', 'changes', 'changes', 'history']);
});

point('[1.5, 11.9, 11.10, 11.11, 11.12] a reader goes on from where it confirmed, never further than it was shown', ({ create, stories }) => {
  const feed = create({ keep: 3 }), put = (key, x) => feed.put({ key, at: 0, value: { x } }), pull = (id, limited) => brief(feed.pull({ id, ...(limited && { limit: limited }) }));
  put('a', 1);
  put('b', 1);
  assert.deepEqual([feed.join({ id: 'all' }), feed.join({ id: 'late', from: 'now', prefix: 'a' })], [{ position: 0 }, { position: 2 }]);
  refused('CONFLICT', () => feed.confirm({ id: 'all', rev: 1 }), () => feed.confirm({ id: 'late', rev: 3 }));
  assert.deepEqual([pull('all', 1), pull('all'), pull('all', 1)], ['1 a put -> 1 more', '1 a put, 2 b put -> 2', '1 a put -> 1 more']);
  assert.deepEqual(feed.confirm({ id: 'all', rev: 1 }), {});
  put('a', 2);
  put('b', 2);
  refused('CONFLICT', () => feed.confirm({ id: 'all', rev: 0 }), () => feed.confirm({ id: 'all', rev: 3 }));
  const reader = (id, more) => ({ id, prefix: '', position: 1, behind: 2, reset: false, ...more });
  assert.deepEqual(feed.readers(), [reader('all'), reader('late', { prefix: 'a', position: 2, behind: 1 })]);
  feed.confirm({ id: 'all', rev: 2 });
  for (const key of ['b', 'c', 'd']) put(key, 3);
  feed.remove({ key: 'd', at: 0 });
  assert.deepEqual(feed.readers(), [reader('all', { position: 2, behind: 3, reset: true }), reader('late', { prefix: 'a', position: 2, behind: 1, reset: true })]);
  assert.equal(pull('all', 1), '3 a put, 5 b put, 6 c put -> 8 reset');
  feed.confirm({ id: 'all', rev: 8 });
  assert.deepEqual(feed.leave({ id: 'late' }), {});
  refused('NOT_FOUND', () => pull('late'), () => feed.confirm({ id: 'late', rev: 99 }), () => feed.leave({ id: 'late' }));
  refused('EXISTS', () => feed.join({ id: 'all' }));
  refused('INVALID', () => feed.join({ id: 'new', from: 'end' }), () => feed.confirm({ id: 'none', rev: -1 }));
  assert.deepEqual(feed.readers(), [reader('all', { position: 8, behind: 0 })]);
  tell(create, stories, { put: 4, remove: 1, batch: 1, join: 2, pull: 4, confirm: 5, leave: 1 }, ['readers', 'changes']);
});
