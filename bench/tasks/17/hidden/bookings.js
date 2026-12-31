import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, book, bookingOf, byId, DAY, DESK, HOUR, memberOf, MIN, rejects, seeded, slot, SLOT, statusOf, T0 } from './fixture.js';

test('[3.1, 3.3, 3.8] a booking has exactly the listed fields', async (t) => {
  const { hall } = await seeded(t);
  assert.deepEqual(await hall.book(slot(3, 1, { note: 'two\nlines', materials: { glue: 2 } }), DESK), {
    rev: 2, changed: true, booking: {
      id: 'B1', seriesId: null, memberId: 'ann', payerId: 'ann', machineId: 'laser', start: T0 + 3 * HOUR, end: T0 + 4 * HOUR, materials: { glue: 2 },
      note: 'two\nlines', status: 'booked', cost: 40, charged: null, offerUntil: null, createdAt: T0, closedAt: null,
    },
  });
  const { members, materials } = await hall.state();
  assert.deepEqual([members[0].held, materials[0].reserved, materials[0].stock], [40, 2, 20]);
});

test('[1.6] slots are whole quarter hours, forwards, at most 32 long', async (t) => {
  const { hall } = await seeded(t);
  for (const [start, end] of [[3 * HOUR + 1, 4 * HOUR], [3 * HOUR, 4 * HOUR + MIN], [4 * HOUR, 4 * HOUR], [4 * HOUR, 3 * HOUR], [3 * HOUR, 11.25 * HOUR]]) {
    await rejects(hall.book({ memberId: 'ann', machineId: 'laser', start: T0 + start, end: T0 + end }, DESK), 'INVALID');
  }
  assert.equal((await book(hall, 3, 8)).cost, 320);
});

test('[3.4] a pro member pays 80 percent, rounded up', async (t) => {
  const { hall } = await seeded(t);
  assert.equal((await book(hall, 3, 0.25, { memberId: 'bob', machineId: 'saw' })).cost, 6);
  assert.equal((await book(hall, 4, 1.25, { memberId: 'bob', machineId: 'saw' })).cost, 28);
  assert.equal((await book(hall, 6, 0.75, { memberId: 'bob', machineId: 'saw' })).cost, 17);
});

test('[3.6, 1.6] neighbours may touch; any overlap is BUSY', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 4);
  await book(hall, 5, 1, { memberId: 'bob' });
  await book(hall, 3, 1, { memberId: 'bob' });
  for (const [from, hours] of [[4, 1], [3.75, 0.5], [2.5, 4], [4.25, 0.25]]) await rejects(hall.book(slot(from, hours, { memberId: 'bob' }), DESK), 'BUSY');
  await book(hall, 4, 1, { memberId: 'bob', machineId: 'saw' });
});

test('[3.8] the reasons come in the stated order', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'saw', guarded: true }, DESK);
  await hall.grant({ memberId: 'ann', points: -915 }, DESK);
  await book(hall, 3);
  await book(hall, 4);
  const greedy = { payerId: 'bob', materials: { glue: 99 } };
  await rejects(hall.book(slot(0, 1, { ...greedy, machineId: 'saw' }), DESK), 'TOO_LATE');
  await rejects(hall.book(slot(3, 1, { ...greedy, machineId: 'saw' }), DESK), 'CERT');
  await rejects(hall.book(slot(3, 1, greedy), DESK), 'BUSY');
  await rejects(hall.book(slot(6, 1, greedy), DESK), 'QUOTA');
  await hall.cancel({ id: 'B2' }, DESK);
  await rejects(hall.book(slot(6, 1, greedy), DESK), 'PAYER');
  await rejects(hall.book(slot(6, 1.25, { materials: { glue: 99 } }), DESK), 'POINTS');
  await rejects(hall.book(slot(6, 1, { materials: { glue: 21 } }), DESK), 'STOCK');
  assert.equal((await book(hall, 6, 1, { materials: { glue: 20 } })).id, 'B3');
});

test('[3.7] two bookings at a time for basic, five for pro; waiting ones do not count', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { wait: true });
  await book(hall, 4);
  await rejects(hall.book(slot(5), DESK), 'QUOTA');
  for (const from of [5, 6, 7, 8, 9]) await book(hall, from, 1, { memberId: 'bob' });
  await rejects(hall.book(slot(10, 1, { memberId: 'bob' }), DESK), 'QUOTA');
});

test('[3.9] wait queues what is only full, and does not hide other errors', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'saw', guarded: true }, DESK);
  assert.equal((await book(hall, 3, 1, { wait: true })).status, 'booked');
  assert.deepEqual((({ status, cost, charged, offerUntil, closedAt }) => [status, cost, charged, offerUntil, closedAt])(await book(hall, 3, 1, { wait: true })),
    ['waiting', 0, null, null, null]);
  assert.equal((await book(hall, 6, 1, { wait: true, materials: { glue: 21 } })).status, 'waiting');
  await rejects(hall.book(slot(0, 1, { wait: true }), DESK), 'TOO_LATE');
  await rejects(hall.book(slot(3, 1, { wait: true, machineId: 'saw' }), DESK), 'CERT');
  await rejects(hall.book(slot(3, 1, { wait: 1 }), DESK), 'INVALID');
});

test('[3.10, 1.3] numbers are given in order and a refused booking uses none', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await rejects(hall.book(slot(3), DESK), 'BUSY');
  assert.equal((await book(hall, 4)).id, 'B2');
});

test('[3.11] moving frees the old slot, keeps the number and prices the new slot afresh', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 2);
  await hall.updateMachine({ id: 'laser', rate: 12 }, DESK);
  const { booking } = await hall.move({ id: 'B1', start: T0 + 4 * HOUR, end: T0 + 7 * HOUR }, DESK);
  assert.deepEqual([booking.id, booking.cost, booking.start], ['B1', 144, T0 + 4 * HOUR]);
  await book(hall, 3, 1, { memberId: 'bob' });
  assert.deepEqual((await hall.move({ id: 'B1', start: T0 + 3 * HOUR, end: T0 + 5 * HOUR, machineId: 'saw' }, DESK)).booking.cost, 56);
  await rejects(hall.move({ id: 'B1', start: T0 + 3.5 * HOUR, end: T0 + 5 * HOUR, machineId: 'laser' }, DESK), 'BUSY');
  assert.equal((await memberOf(hall, 'ann')).held, 56);
});

test('[3.11] moving counts its own points as free, but no more than that', async (t) => {
  const { hall } = await seeded(t);
  await hall.grant({ memberId: 'ann', points: -920 }, DESK);
  await book(hall, 3, 1);
  assert.equal((await hall.move({ id: 'B1', start: T0 + 3 * HOUR, end: T0 + 5 * HOUR }, DESK)).booking.cost, 80);
  await rejects(hall.move({ id: 'B1', start: T0 + 3 * HOUR, end: T0 + 5.25 * HOUR }, DESK), 'POINTS');
});

test('[3.11] a booking can be moved until two hours before it starts', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  await rejects(hall.move({ id: 'B2', start: T0 + 6 * HOUR, end: T0 + 7 * HOUR }, DESK), 'STATE');
  await rejects(hall.move({ id: 'B1', start: T0, end: T0 + HOUR }, DESK), 'TOO_LATE');
  clock.time = T0 + HOUR;
  await hall.move({ id: 'B1', start: T0 + 3.25 * HOUR, end: T0 + 4 * HOUR }, DESK);
  clock.time += SLOT + 1;
  await rejects(hall.move({ id: 'B1', start: T0 + 9 * HOUR, end: T0 + 10 * HOUR }, DESK), 'TOO_LATE');
});

test('[3.12] notes change at any time, materials only while the booking is open and in stock', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 15 } });
  assert.deepEqual((await hall.updateBooking({ id: 'B1', materials: { glue: 20 } }, DESK)).booking.materials, { glue: 20 });
  await rejects(hall.updateBooking({ id: 'B1', materials: { glue: 21 } }, DESK), 'STOCK');
  await rejects(hall.updateBooking({ id: 'B1', materials: { tape: 1 } }, DESK), 'NOT_FOUND');
  await rejects(hall.updateBooking({ id: 'B1' }, DESK), 'INVALID');
  await hall.cancel({ id: 'B1' }, DESK);
  await rejects(hall.updateBooking({ id: 'B1', materials: {} }, DESK), 'STATE');
  assert.equal((await hall.updateBooking({ id: 'B1', note: 'late' }, DESK)).booking.note, 'late');
});

test('[3.13, 7.4] cancelling is free up to exactly two hours before, then costs half rounded up', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 0.25, { machineId: 'saw' });
  await book(hall, 4, 0.25, { machineId: 'saw' });
  clock.time = T0 + HOUR;
  const free = (await hall.cancel({ id: 'B1' }, DESK)).booking;
  assert.deepEqual([free.status, free.cost, free.charged, free.closedAt], ['cancelled', 7, 0, T0 + HOUR]);
  clock.time = T0 + 2 * HOUR + 1;
  assert.equal((await hall.cancel({ id: 'B2' }, DESK)).booking.charged, 4);
  assert.equal((await memberOf(hall, 'ann')).balance, 996);
  assert.equal((await hall.ledger({ after: 3 })).length, 1);
  await rejects(hall.cancel({ id: 'B2' }, DESK), 'STATE');
});

test('[3.14] a series fails as a whole, and earlier dates count for later ones', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 27, 1, { memberId: 'bob' });
  const series = { ...slot(3), everyDays: 1, count: 2 };
  await rejects(hall.bookSeries(series, DESK), 'BUSY');
  await rejects(hall.bookSeries({ ...series, everyDays: 2, count: 3 }, DESK), 'QUOTA');
  await rejects(hall.bookSeries({ ...series, count: 1 }, DESK), 'INVALID');
  assert.equal((await hall.state()).bookings.length, 1);
  const made = await hall.bookSeries({ ...series, everyDays: 2 }, DESK);
  assert.deepEqual([made.seriesId, made.bookings.map(({ id, start, seriesId }) => [id, start, seriesId]), made.skipped],
    ['S1', [['B2', T0 + 3 * HOUR, 'S1'], ['B3', T0 + 3 * HOUR + 2 * DAY, 'S1']], []]);
});

test('[3.14] a series skips or queues the dates it cannot have', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 27, 1, { memberId: 'ann' });
  const series = { ...slot(3, 1, { memberId: 'bob' }), everyDays: 1, count: 3 };
  const skipped = await hall.bookSeries({ ...series, onBusy: 'skip' }, DESK);
  assert.deepEqual([skipped.bookings.map(({ id }) => id), skipped.skipped], [['B2', 'B3'], [T0 + 27 * HOUR]]);
  const queued = await hall.bookSeries({ ...series, onBusy: 'wait' }, DESK);
  assert.deepEqual([queued.seriesId, queued.bookings.map(({ status }) => status)], ['S2', ['waiting', 'waiting', 'waiting']]);
  await rejects(hall.bookSeries({ ...series, onBusy: 'skip' }, DESK), 'BUSY');
  assert.equal((await book(hall, 60, 1, { memberId: 'bob' })).id, 'B7');
});

test('[3.15] cancelling a series takes only what is still open from the given time, each at its own price', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.bookSeries({ ...slot(3, 1, { memberId: 'bob' }), everyDays: 1, count: 4 }, DESK);
  await hall.cancel({ id: 'B3' }, DESK);
  clock.time = T0 + 26 * HOUR;
  const { bookings } = await hall.cancelSeries({ seriesId: 'S1' }, DESK);
  assert.deepEqual(bookings.map(({ id, charged }) => [id, charged]), [['B2', 16], ['B4', 0]]);
  await rejects(hall.cancelSeries({ seriesId: 'S1' }, DESK), 'STATE');
  await rejects(hall.cancelSeries({ seriesId: 'S2' }, DESK), 'NOT_FOUND');
  await hall.bookSeries({ ...slot(30), everyDays: 1, count: 2 }, DESK);
  assert.deepEqual((await hall.cancelSeries({ seriesId: 'S2', from: T0 + 31 * HOUR }, DESK)).bookings.map(({ id }) => id), ['B6']);
});

test('[3.16] checking in opens a quarter of an hour early and waits for the machine', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 4, 1, { memberId: 'bob' });
  clock.time = T0 + 3 * HOUR - SLOT - 1;
  await rejects(hall.checkIn({ id: 'B1' }, ANN), 'TOO_EARLY');
  clock.time += 1;
  assert.equal((await hall.checkIn({ id: 'B1' }, ANN)).booking.status, 'active');
  await rejects(hall.checkIn({ id: 'B1' }, ANN), 'STATE');
  clock.time = T0 + 4 * HOUR - SLOT;
  await rejects(hall.checkIn({ id: 'B2' }, DESK), 'BUSY');
  await hall.finish({ id: 'B1' }, ANN);
  assert.equal((await hall.checkIn({ id: 'B2' }, DESK)).booking.status, 'active');
});

test('[3.17, 7.4] finishing early charges the slots begun and the materials used', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.addMaterial({ id: 'wood', name: 'Wood' }, DESK);
  await hall.restock({ materialId: 'wood', qty: 5 }, DESK);
  await book(hall, 3, 0.75, { machineId: 'saw', materials: { wood: 3, glue: 4 } });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  clock.time += SLOT + 1;
  await rejects(hall.finish({ id: 'B1', used: { wood: 4 } }, ANN), 'INVALID');
  await rejects(hall.finish({ id: 'B1', used: { tape: 0 } }, ANN), 'INVALID');
  const { booking } = await hall.finish({ id: 'B1', used: { wood: 1 } }, ANN);
  assert.deepEqual([booking.status, booking.cost, booking.charged, booking.end, booking.materials],
    ['done', 21, 14, T0 + 3.75 * HOUR, { wood: 3, glue: 4 }]);
  assert.deepEqual((await hall.ledger({ after: 4 })).map(({ account, ownerId, kind, amount, bookingId }) => [account, ownerId, kind, amount, bookingId]),
    [['points', 'ann', 'charge', -14, 'B1'], ['stock', 'glue', 'use', -4, 'B1'], ['stock', 'wood', 'use', -1, 'B1']]);
});

test('[3.17] at least one slot is charged, even when finished before the start', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1);
  clock.time = T0 + 3 * HOUR - SLOT;
  await rejects(hall.finish({ id: 'B1' }, ANN), 'STATE');
  await hall.checkIn({ id: 'B1' }, ANN);
  assert.equal((await hall.finish({ id: 'B1' }, ANN)).booking.charged, 10);
  assert.equal(byId((await hall.state()).members, 'ann').held, 0);
  assert.deepEqual(await statusOf(hall, 'B1'), ['done']);
  assert.equal((await bookingOf(hall, 'B1')).closedAt, clock.time);
});

test('[3.2, 3.5, 3.6] an ended booking stays as it is and holds nothing', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 1 } });
  await book(hall, 5);
  await book(hall, 5, 1, { memberId: 'bob', wait: true });
  await book(hall, 7, 1, { memberId: 'bob' });
  await hall.cancel({ id: 'B4' }, DESK);
  await book(hall, 7, 1, { memberId: 'bob' });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  clock.time = T0 + 5.25 * HOUR;
  const { bookings, members, materials } = await hall.state();
  assert.deepEqual(bookings.map(({ status }) => status), ['done', 'missed', 'expired', 'cancelled', 'booked']);
  assert.deepEqual([members[0].held, members[1].held, materials[0].reserved], [0, 32, 0]);
  for (const id of ['B1', 'B2', 'B3', 'B4']) {
    for (const op of ['cancel', 'confirm', 'checkIn', 'finish']) await rejects(hall[op]({ id }, DESK), 'STATE');
    await rejects(hall.move({ id, start: T0 + 9 * HOUR, end: T0 + 10 * HOUR }, DESK), 'STATE');
  }
  assert.deepEqual((await hall.state()).bookings, bookings);
  await book(hall, 5.5, 1, { memberId: 'bob' });
});
