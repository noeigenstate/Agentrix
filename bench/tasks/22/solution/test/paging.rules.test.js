// Rules of section 4 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaging } from '../src/services/paging.js';

const code = (wanted) => (error) => error.code === wanted;
const NIGHT = { from: 79_200, to: 21_600 };
const calls = ({ pages }) => pages.map(({ at, kind, person, for: forWhom, step, round }) => `${at} ${kind} ${person} ${forWhom} ${step}/${round}`);

function desk(policy, urgency = 'high', contacts = []) {
  const paging = createPaging();
  paging.setPolicy({ id: 'p', ...policy });
  contacts.forEach((contact) => paging.setContact(contact));
  return { paging, first: calls(paging.open({ id: 'i', policy: 'p', urgency, at: 1000 })) };
}

test('4.2 rounds wait for the first step again', () => {
  const { paging } = desk({ rounds: 2, steps: [{ wait: 10, people: ['ann'] }, { wait: 20, people: ['bob'] }] });
  assert.deepEqual(calls(paging.tick({ at: 9999 })), ['1010 page ann ann 1/1', '1030 page bob bob 2/1', '1040 page ann ann 1/2', '1060 page bob bob 2/2']);
});

test('4.3 4.4 4.5 quiet hours hand over, hold back once, and never call twice at a moment', () => {
  const contacts = [{ person: 'ann', quiet: NIGHT, standIn: 'bob' }, { person: 'cid', quiet: NIGHT, standIn: 'ann' }];
  const { paging, first } = desk({ rounds: 2, steps: [{ wait: 0, people: ['ann', 'bob', 'cid'] }] }, 'low', contacts);
  assert.deepEqual(first, ['1000 page bob ann 1/1']);
  paging.setContact({ person: 'cid' });
  assert.deepEqual(paging.incident({ id: 'i' }).waiting, [{ person: 'cid', at: 21_600 }]);
  assert.deepEqual(calls(paging.tick({ at: 30_000 })), ['21600 page cid cid 1/1']);
});

test('4.6 4.7 4.8 an expired takeover starts anew at once, escalating goes on where it stopped', () => {
  const { paging } = desk({ steps: [{ wait: 50, people: ['ann'] }, { wait: 50, people: ['bob'] }] });
  paging.ack({ id: 'i', person: 'eva', at: 1010, hold: 60 });
  assert.deepEqual(calls(paging.tick({ at: 1100 })), ['1070 page ann ann 1/1']);
  paging.ack({ id: 'i', person: 'eva', at: 1110 });
  assert.deepEqual(calls(paging.escalate({ id: 'i', at: 1110 })), ['1110 page bob bob 2/1']);
  assert.deepEqual([paging.incident({ id: 'i' }).state, paging.incident({ id: 'i' }).ackedBy], ['spent', null]);
  paging.ack({ id: 'i', person: 'eva', at: 1120 });
  assert.throws(() => paging.escalate({ id: 'i', at: 1130 }), code('STATE'));
  assert.deepEqual(paging.tick({ at: 1120 }), { pages: [] });
});

test('4.9 4.11 the end is not told to sleepers, and equal moments go by incident', () => {
  const { paging } = desk({ steps: [{ wait: 100, people: ['ann', 'bob'] }] }, 'low');
  paging.open({ id: 'a', policy: 'p', urgency: 'high', at: 1000 });
  assert.deepEqual(paging.upcoming(), { at: 1100, id: 'a' });
  assert.deepEqual(paging.tick({ at: 1100 }).pages.map(({ id }) => id), ['a', 'a', 'i', 'i']);
  paging.setContact({ person: 'ann', quiet: NIGHT, standIn: 'bob' });
  assert.deepEqual(calls(paging.resolve({ id: 'i', at: 1200 })), ['1200 done bob bob null/null']);
});
