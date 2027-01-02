import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaging } from '../src/services/paging.js';

const code = (wanted) => (error) => error.code === wanted;

function desk({ urgency = 'high', ...policy } = {}) {
  const paging = createPaging();
  paging.setPolicy({ id: 'night', steps: [{ wait: 0, people: ['ann'] }, { wait: 300, people: ['bob', 'cid'] }], ...policy });
  return { paging, opened: paging.open({ id: 'i1', policy: 'night', urgency, at: 1000 }) };
}
const calls = ({ pages }) => pages.map(({ at, kind, person }) => `${at} ${kind} ${person}`);

test('people are called step by step', () => {
  const { paging, opened } = desk();
  assert.deepEqual(opened, { pages: [{ seq: 1, at: 1000, id: 'i1', kind: 'page', person: 'ann', for: 'ann', step: 1, round: 1 }] });
  assert.deepEqual(paging.incident({ id: 'i1' }).next, { at: 1300, step: 2, round: 1 });
  assert.deepEqual(calls(paging.tick({ at: 2000 })), ['1300 page bob', '1300 page cid']);
  assert.equal(paging.incident({ id: 'i1' }).state, 'spent');
});

test('nobody else is called once somebody took over', () => {
  const { paging } = desk();
  paging.ack({ id: 'i1', person: 'ann', at: 1100 });
  assert.deepEqual(paging.tick({ at: 5000 }), { pages: [] });
  assert.equal(paging.incident({ id: 'i1' }).ackedBy, 'ann');
  assert.deepEqual(paging.response({ policy: 'night' }), { opened: 1, unresolved: 1, acked: 1, average: 100, slowest: 100 });
});

test('a page that is not urgent waits for the morning', () => {
  const paging = createPaging();
  paging.setPolicy({ id: 'night', steps: [{ wait: 0, people: ['ann'] }] });
  paging.setContact({ person: 'ann', quiet: { from: 79_200, to: 21_600 } });
  assert.deepEqual(paging.open({ id: 'i1', policy: 'night', urgency: 'low', at: 1000 }), { pages: [] });
  assert.deepEqual(calls(paging.tick({ at: 30_000 })), ['21600 page ann']);
});

test('those who were called hear when it is over', () => {
  const { paging } = desk();
  assert.deepEqual(calls(paging.escalate({ id: 'i1', at: 1010 })), ['1010 page bob', '1010 page cid']);
  assert.deepEqual(calls(paging.resolve({ id: 'i1', at: 1020 })), ['1020 done ann', '1020 done bob', '1020 done cid']);
  assert.throws(() => paging.ack({ id: 'i1', person: 'ann', at: 1030 }), code('STATE'));
});

test('the next thing to come is known', () => {
  const { paging } = desk();
  assert.deepEqual(paging.upcoming(), { at: 1300, id: 'i1' });
  assert.throws(() => paging.open({ id: 'i1', policy: 'night', urgency: 'low', at: 1000 }), code('EXISTS'));
});
