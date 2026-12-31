import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, book, bookingOf, DAY, DESK, HOUR, memberOf, rejects, seeded, slot, SLOT, T0 } from './fixture.js';

const short = (rows) => rows.map(({ account, ownerId, kind, amount, bookingId }) => [account, ownerId, kind, amount, bookingId]);

test('[7.1, 7.2] every entry carries its number, version, time and owner', async (t) => {
  const { hall } = await seeded(t);
  await hall.restock({ materialId: 'glue', qty: -4 }, DESK);
  assert.deepEqual(await hall.ledger(), [
    { seq: 1, rev: 1, at: T0, account: 'points', ownerId: 'ann', kind: 'grant', amount: 1000, bookingId: null },
    { seq: 2, rev: 1, at: T0, account: 'points', ownerId: 'bob', kind: 'grant', amount: 1000, bookingId: null },
    { seq: 3, rev: 1, at: T0, account: 'stock', ownerId: 'glue', kind: 'restock', amount: 20, bookingId: null },
    { seq: 4, rev: 2, at: T0, account: 'stock', ownerId: 'glue', kind: 'restock', amount: -4, bookingId: null },
  ]);
});

test('[7.1] nothing of amount zero is entered', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.addMachine({ id: 'bench', name: 'Bench', rate: 0 }, DESK);
  await book(hall, 3, 1, { machineId: 'bench', materials: { glue: 2 } });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  await hall.finish({ id: 'B1', used: { glue: 0 } }, ANN);
  assert.equal((await hall.ledger()).length, 3);
});

test('[7.2, 3.5] points and stock can be taken only down to what bookings hold', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 5 } });
  await rejects(hall.grant({ memberId: 'ann', points: -961 }, DESK), 'POINTS');
  await rejects(hall.restock({ materialId: 'glue', qty: -16 }, DESK), 'STOCK');
  await hall.grant({ memberId: 'ann', points: -960 }, DESK);
  await hall.restock({ materialId: 'glue', qty: -15 }, DESK);
  for (const points of [0, 1.5, '5', 1_000_001]) await rejects(hall.grant({ memberId: 'ann', points }, DESK), 'INVALID');
  await rejects(hall.grant({ memberId: 'cat', points: 1 }, DESK), 'NOT_FOUND');
});

test('[7.3] a transfer is two entries, giver first, and only of free points', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await rejects(hall.transfer({ fromId: 'ann', toId: 'bob', points: 961 }, DESK), 'POINTS');
  await rejects(hall.transfer({ fromId: 'ann', toId: 'ann', points: 1 }, DESK), 'INVALID');
  await rejects(hall.transfer({ fromId: 'ann', toId: 'cat', points: 1 }, DESK), 'NOT_FOUND');
  await hall.transfer({ fromId: 'ann', toId: 'bob', points: 960 }, DESK);
  assert.deepEqual(short(await hall.ledger({ after: 3 })), [['points', 'ann', 'transfer', -960, null], ['points', 'bob', 'transfer', 960, null]]);
});

test('[7.4, 12.2] materials are entered in ASCII order of their ids, numbers included', async (t) => {
  const { hall, clock } = await seeded(t);
  for (const id of ['9', '10', 'B', 'a']) await hall.addMaterial({ id, name: id }, DESK);
  for (const materialId of ['9', '10', 'B', 'a']) await hall.restock({ materialId, qty: 5 }, DESK);
  await book(hall, 3, 1, { materials: { a: 1, 9: 1, B: 1, 10: 1 } });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  clock.time = T0 + 5 * HOUR;
  assert.deepEqual(short(await hall.ledger({ account: 'stock', after: 7 })).map(([, id]) => id), ['10', '9', 'B', 'a']);
  assert.match(await hall.exportCsv('bookings'), /,10:1;9:1;B:1;a:1,/);
});

test('[7.5] notices follow every change of status, except those the member makes', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  await book(hall, 3, 1, { memberId: 'bob', wait: true }, ANN);
  await hall.cancel({ id: 'B1' }, ANN);
  await hall.updateBooking({ id: 'B2', note: 'x' }, DESK);
  await hall.confirm({ id: 'B2' }, { actor: 'bob' });
  await hall.cancel({ id: 'B2' }, DESK);
  assert.deepEqual(await hall.notices(), [
    { seq: 1, rev: 3, at: T0, memberId: 'bob', bookingId: 'B2', from: null, to: 'waiting' },
    { seq: 2, rev: 4, at: T0, memberId: 'bob', bookingId: 'B2', from: 'waiting', to: 'offered' },
    { seq: 3, rev: 7, at: T0, memberId: 'bob', bookingId: 'B2', from: 'booked', to: 'cancelled' },
  ]);
});

test('[7.5] within one change only the first and last status count, in order of booking number', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 4, 1, { memberId: 'bob' });
  await hall.batch([
    { op: 'book', input: slot(5, 1, { memberId: 'bob' }) }, { op: 'cancel', input: { id: 'B3' } },
    { op: 'cancel', input: { id: 'B2' } }, { op: 'cancel', input: { id: 'B1' } },
  ], DESK);
  assert.deepEqual((await hall.notices({ after: 2 })).map(({ seq, bookingId, from, to }) => [seq, bookingId, from, to]),
    [[3, 'B1', 'booked', 'cancelled'], [4, 'B2', 'booked', 'cancelled'], [5, 'B3', null, 'cancelled']]);
});

test('[7.5, 2.9] notices go to the member, not to the payer', async (t) => {
  const { hall } = await seeded(t);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 100 }, DESK);
  await book(hall, 3, 1, { payerId: 'bob' }, { actor: 'bob' });
  assert.deepEqual((await hall.notices()).map(({ memberId }) => memberId), ['ann']);
  assert.deepEqual(await hall.notices({ memberId: 'bob' }), []);
});

test('[14.4] ledger and notices filter by every given condition', async (t) => {
  const { hall } = await seeded(t);
  await hall.grant({ memberId: 'ann', points: 5 }, DESK);
  assert.deepEqual((await hall.ledger({ account: 'points', ownerId: 'ann', after: 1 })).map(({ seq }) => seq), [4]);
  assert.deepEqual((await hall.ledger({ account: 'stock' })).map(({ seq }) => seq), [3]);
  assert.deepEqual(await hall.ledger({ ownerId: 'nobody' }), []);
  await rejects(hall.ledger({ account: 'gold' }), 'INVALID');
});

test('[14.5, 14.9, 1.6] a statement opens, lists and closes over a half-open span', async (t) => {
  const { hall, clock } = await seeded(t);
  clock.time = T0 + HOUR;
  await hall.grant({ memberId: 'ann', points: 5 }, DESK);
  clock.time = T0 + 2 * HOUR;
  await hall.transfer({ fromId: 'ann', toId: 'bob', points: 50 }, DESK);
  const { opening, closing, entries, memberId } = await hall.statement({ memberId: 'ann', from: T0 + HOUR, to: T0 + 2 * HOUR });
  assert.deepEqual([memberId, opening, closing, entries.map(({ seq }) => seq)], ['ann', 1000, 1005, [4]]);
  assert.equal((await hall.statement({ memberId: 'ann', from: T0 + HOUR, to: T0 + 2 * HOUR + 1 })).closing, 955);
  await rejects(hall.statement({ memberId: 'ann', from: T0, to: T0 }), 'INVALID');
  await rejects(hall.statement({ memberId: 'cat', from: T0, to: T0 + 1 }), 'NOT_FOUND');
});

test('[14.6] usage counts what is ended now and nets out what undo gave back', async (t) => {
  const { hall, clock } = await seeded(t);
  for (const from of [3, 5]) await book(hall, from);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  clock.time = T0 + 2 * HOUR;
  await hall.cancel({ id: 'B1' }, DESK);
  await hall.undo(DESK);
  clock.time = T0 + 2.5 * HOUR;
  await hall.cancel({ id: 'B1' }, DESK);
  clock.time = T0 + DAY;
  assert.deepEqual(await hall.usage({ from: T0, to: T0 + DAY }), [
    { machineId: 'laser', done: 0, missed: 1, cancelled: 1, expired: 1, points: 40 },
    { machineId: 'saw', done: 0, missed: 0, cancelled: 0, expired: 0, points: 0 },
  ]);
  const [laser] = await hall.usage({ from: T0 + 2 * HOUR, to: T0 + 2.5 * HOUR });
  assert.deepEqual([laser.cancelled, laser.points], [0, 0]);
});

test('[14.7, 3.6] free slots are exactly the starts that book accepts', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.updateMachine({ id: 'laser', buffer: 15 }, DESK);
  await book(hall, 2, 1);
  await hall.addClosure({ machineId: 'laser', start: T0 + 4.5 * HOUR, end: T0 + 5 * HOUR }, DESK);
  await book(hall, 6.5, 0.5, { memberId: 'bob' });
  clock.time = T0 + HOUR / 2;
  const starts = await hall.freeSlots({ machineId: 'laser', from: T0 + 1, to: T0 + 7 * HOUR, slots: 3 });
  assert.deepEqual(starts.map((start) => (start - T0) / HOUR), [0.75, 1, 3.25, 3.5, 3.75, 5, 5.25, 5.5]);
  for (let start = T0; start < T0 + 6.5 * HOUR; start += SLOT) {
    const input = slot(0, 1, { memberId: 'bob', start, end: start + 3 * SLOT });
    const outcome = await hall.batch([{ op: 'book', input }], { ...DESK, dryRun: true }).then(() => true, () => false);
    assert.equal(outcome, starts.includes(start), `start ${(start - T0) / HOUR}`);
  }
});

test('[14.7] free slots mind the certificate when a member is named, and the 31 day limit', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'saw', guarded: true }, DESK);
  await hall.certify({ memberId: 'ann', machineId: 'saw', until: T0 + 1.5 * HOUR }, DESK);
  const ask = { machineId: 'saw', from: T0, to: T0 + 2 * HOUR, slots: 4 };
  assert.deepEqual(await hall.freeSlots({ ...ask, memberId: 'ann' }), [T0 + SLOT, T0 + 2 * SLOT]);
  assert.deepEqual(await hall.freeSlots({ ...ask, memberId: 'bob' }), []);
  assert.equal((await hall.freeSlots(ask)).length, 4);
  await hall.freeSlots({ ...ask, to: T0 + 31 * DAY });
  await rejects(hall.freeSlots({ ...ask, to: T0 + 31 * DAY + 1 }), 'INVALID');
  await rejects(hall.freeSlots({ ...ask, machineId: 'mill' }), 'NOT_FOUND');
});

test('[7.1, 3.5] balances always equal their entries', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 2 } });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  clock.time = T0 + 6 * HOUR;
  const total = async (ownerId) => (await hall.ledger({ ownerId })).reduce((sum, { amount }) => sum + amount, 0);
  assert.deepEqual([await total('ann'), await total('glue')], [960, 18]);
  assert.deepEqual([(await memberOf(hall, 'ann')).balance, (await hall.state()).materials[0].stock, (await bookingOf(hall, 'B1')).charged], [960, 18, 40]);
});
