import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, book, bookingOf, DAY, DESK, everything, HOUR, memberOf, MIN, open, rejects, seeded, slot, SLOT, statusOf, T0 } from './fixture.js';

const seen = async (hall, after) => (await hall.history({ after })).map(({ op, at, actor }) => [op, at - T0, actor]);

test('[4.1, 4.2] a freed slot is offered in the same change, for half an hour, at the price of that moment', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  await hall.updateMachine({ id: 'laser', rate: 20 }, DESK);
  clock.time = T0 + MIN;
  const { rev } = await hall.cancel({ id: 'B1' }, DESK);
  const offered = await bookingOf(hall, 'B2');
  assert.deepEqual([rev, (await hall.state()).rev, offered.status, offered.cost, offered.offerUntil], [5, 5, 'offered', 64, T0 + 31 * MIN]);
  assert.equal((await memberOf(hall, 'bob')).held, 64);
});

test('[4.2] an offer never lasts past the start of the booking', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  clock.time = T0 + 3 * HOUR - 10 * MIN;
  await hall.cancel({ id: 'B1' }, DESK);
  assert.equal((await bookingOf(hall, 'B2')).offerUntil, T0 + 3 * HOUR);
});

test('[4.2] the queue goes by number, passes over who cannot have the slot, and counts who just got one', async (t) => {
  const { hall } = await seeded(t);
  await hall.addMember({ id: 'cat', name: 'Cat' }, DESK);
  await book(hall, 3, 2);
  await book(hall, 3, 1, { memberId: 'cat', wait: true });
  await book(hall, 4, 1, { memberId: 'bob', wait: true });
  await book(hall, 4.5, 1, { memberId: 'bob', wait: true });
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  await hall.cancel({ id: 'B1' }, DESK);
  assert.deepEqual(await statusOf(hall, 'B2', 'B3', 'B4', 'B5'), ['waiting', 'offered', 'waiting', 'offered']);
});

test('[4.1] points, stock, quota, limits and certificates that arrive also make offers', async (t) => {
  const { hall } = await seeded(t);
  await hall.addMember({ id: 'cat', name: 'Cat' }, DESK);
  await book(hall, 3, 1, { memberId: 'cat', wait: true });
  await book(hall, 4, 1, { memberId: 'bob', wait: true, materials: { glue: 25 } });
  await book(hall, 5, 1, { memberId: 'bob', payerId: 'ann', wait: true });
  await hall.grant({ memberId: 'cat', points: 39 }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['waiting', 'waiting', 'waiting']);
  await hall.grant({ memberId: 'cat', points: 1 }, DESK);
  await hall.restock({ materialId: 'glue', qty: 5 }, DESK);
  await hall.allowPayer({ payerId: 'ann', memberId: 'bob', limit: 32 }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['offered', 'offered', 'offered']);
  await book(hall, 6);
  await book(hall, 7);
  await book(hall, 8, 1, { wait: true });
  await hall.updateMember({ id: 'ann', tier: 'pro' }, DESK);
  assert.deepEqual([(await bookingOf(hall, 'B6')).status, (await bookingOf(hall, 'B6')).cost], ['offered', 32]);
});

test('[4.3, 3.4] confirming keeps the price of the offer', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  await rejects(hall.confirm({ id: 'B2' }, DESK), 'STATE');
  await hall.cancel({ id: 'B1' }, DESK);
  await hall.updateMachine({ id: 'laser', rate: 90 }, DESK);
  const { booking } = await hall.confirm({ id: 'B2' }, DESK);
  assert.deepEqual([booking.status, booking.cost, booking.offerUntil], ['booked', 32, null]);
});

test('[4.4, 4.1] a batch that frees a slot and books it leaves the queue waiting', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  await hall.batch([{ op: 'cancel', input: { id: 'B1' } }, { op: 'book', input: slot(3.5) }], DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['cancelled', 'waiting', 'booked']);
});

test('[5.1, 5.2] each status ends exactly at its due time', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 3 } });
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  clock.time = T0 + 3 * HOUR - 1;
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['booked', 'waiting']);
  clock.time += 1;
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['booked', 'expired']);
  clock.time += SLOT - 1;
  assert.deepEqual(await statusOf(hall, 'B1'), ['booked']);
  clock.time += 1;
  await rejects(hall.checkIn({ id: 'B1' }, ANN), 'STATE');
  const { status, charged, closedAt } = await bookingOf(hall, 'B1');
  assert.deepEqual([status, charged, closedAt, (await hall.state()).materials[0].stock], ['missed', 20, T0 + 3 * HOUR + SLOT, 20]);
});

test('[5.1] time running out completes a booking and uses everything', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 3 } });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  clock.time = T0 + 9 * HOUR;
  const { status, charged, closedAt } = await bookingOf(hall, 'B1');
  assert.deepEqual([status, charged, closedAt], ['done', 40, T0 + 4 * HOUR]);
  const { members, materials } = await hall.state();
  assert.deepEqual([members[0].balance, materials[0].stock, materials[0].reserved], [960, 17, 0]);
});

test('[5.3, 5.1] overdue changes are recorded one by one at their own times, offers and their expiry included', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 2);
  await book(hall, 4, 1, { memberId: 'bob', wait: true });
  clock.time = T0 + 2 * DAY;
  assert.deepEqual(await seen(hall, 3), [['miss', 3 * HOUR + SLOT, 'system'], ['expire', 3.75 * HOUR, 'system']]);
  const { status, cost, charged, closedAt } = await bookingOf(hall, 'B2');
  assert.deepEqual([status, cost, charged, closedAt], ['expired', 32, 0, T0 + 3.75 * HOUR]);
});

test('[5.3] ties go to the lower number, and top-ups come before bookings', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { machineId: 'saw', memberId: 'bob' });
  await hall.addTopup({ memberId: 'bob', points: 5, everyDays: 1, from: T0 + 3.25 * HOUR, count: 1 }, DESK);
  await hall.addTopup({ memberId: 'ann', points: 5, everyDays: 1, from: T0 + 3.25 * HOUR, count: 1 }, DESK);
  clock.time = T0 + DAY;
  assert.deepEqual((await hall.ledger({ after: 3 })).map(({ ownerId, kind }) => [ownerId, kind]),
    [['bob', 'topup'], ['ann', 'topup'], ['ann', 'charge'], ['bob', 'charge']]);
});

test('[5.3] one late look gives the same versions, times, accounts and notices as looking every quarter of an hour', async (t) => {
  const run = async (step) => {
    const { hall, clock } = await seeded(t);
    await hall.addMember({ id: 'cat', name: 'Cat' }, DESK);
    await hall.addTopup({ memberId: 'cat', points: 30, everyDays: 1, from: T0 + 2 * HOUR, count: 3 }, DESK);
    await hall.updateMachine({ id: 'laser', buffer: 15 }, DESK);
    await book(hall, 3, 2);
    await book(hall, 4, 1, { memberId: 'cat', wait: true });
    await book(hall, 28, 1, { memberId: 'cat', wait: true });
    await book(hall, 28, 2, { memberId: 'bob', wait: true });
    await book(hall, 4.25, 1, { memberId: 'bob', wait: true });
    for (; step && clock.time < T0 + 3 * DAY; clock.time += step) await hall.history();
    clock.time = T0 + 3 * DAY;
    return everything(hall);
  };
  const [late, often] = [await run(0), await run(SLOT)];
  assert.deepEqual(late, often);
  assert.ok(late.history.length > 14, 'nothing happened in between');
});

test('[5.4] the hall\'s time never goes back', async (t) => {
  const { hall, clock } = await seeded(t);
  clock.time = T0 + 2 * HOUR;
  await book(hall, 6);
  clock.time = T0;
  assert.equal((await book(hall, 7)).createdAt, T0 + 2 * HOUR);
  await rejects(hall.book(slot(1.5, 0.25), DESK), 'TOO_LATE');
});

test('[1.3, 5.2] a refused call still leaves the overdue changes recorded', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  clock.time = T0 + 5 * HOUR;
  await rejects(hall.cancel({ id: 'B1' }, DESK), 'STATE');
  assert.deepEqual(await seen(hall, 2), [['miss', 3.25 * HOUR, 'system']]);
});

test('[6.1, 6.2, 3.6] a closure puts bookings back in the queue without charge, and lifting it offers them again', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 4, 1, { memberId: 'bob' });
  clock.time = T0 + 1.5 * HOUR;
  const { closure } = await hall.addClosure({ machineId: 'laser', start: T0 + 3.5 * HOUR, end: T0 + 4 * HOUR, reason: 'lens' }, DESK);
  assert.deepEqual(closure, { id: 'C1', machineId: 'laser', start: T0 + 3.5 * HOUR, end: T0 + 4 * HOUR, reason: 'lens' });
  const back = await bookingOf(hall, 'B1');
  assert.deepEqual([back.status, back.cost, back.charged, back.offerUntil, (await statusOf(hall, 'B2'))[0]], ['waiting', 0, null, null, 'booked']);
  await rejects(hall.book(slot(3.75, 0.25), DESK), 'BUSY');
  await hall.removeClosure({ id: 'C1' }, DESK);
  assert.deepEqual([(await statusOf(hall, 'B1'))[0], (await memberOf(hall, 'ann')).balance], ['offered', 1000]);
});

test('[6.3] a closure over a booking in use, or already begun, is refused', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 2);
  await book(hall, 3, 2, { memberId: 'bob', machineId: 'saw' });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  const closure = (machineId, from) => hall.addClosure({ machineId, start: T0 + from * HOUR, end: T0 + 6 * HOUR }, DESK);
  await rejects(closure('laser', 4), 'BUSY');
  await rejects(closure('saw', 4), 'BUSY');
  await closure('laser', 5);
  await rejects(hall.addClosure({ machineId: 'saw', start: T0, end: T0 + 3 * HOUR }, DESK), 'TOO_LATE');
});

test('[6.2, 6.3] losing or shortening a certificate, or guarding a machine, sends bookings back to the queue', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 5);
  await hall.certify({ memberId: 'ann', machineId: 'laser', until: T0 + 4 * HOUR }, DESK);
  await hall.updateMachine({ id: 'laser', guarded: true }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['booked', 'waiting']);
  await hall.certify({ memberId: 'ann', machineId: 'laser', until: T0 + 9 * HOUR }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['booked', 'offered']);
  await hall.uncertify({ memberId: 'ann', machineId: 'laser' }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['waiting', 'waiting']);
});

test('[7.6, 5.4] a standing top-up pays each round at its time and then disappears', async (t) => {
  const { hall, clock } = await open(t);
  await hall.addMember({ id: 'ann', name: 'Ann' }, DESK);
  await rejects(hall.addTopup({ memberId: 'ann', points: 30, everyDays: 2, from: T0, count: 2 }, DESK), 'TOO_LATE');
  const { topup } = await hall.addTopup({ memberId: 'ann', points: 30, everyDays: 2, from: T0 + HOUR, count: 2 }, DESK);
  assert.deepEqual(topup, { id: 'P1', memberId: 'ann', points: 30, everyDays: 2, nextAt: T0 + HOUR, left: 2 });
  clock.time = T0 + DAY;
  assert.deepEqual((await hall.state()).topups, [{ ...topup, nextAt: T0 + HOUR + 2 * DAY, left: 1 }]);
  await rejects(hall.removeMember({ id: 'ann' }, DESK), 'IN_USE');
  clock.time = T0 + 9 * DAY;
  const { topups, members, at } = await hall.state();
  assert.deepEqual([topups, members[0].balance, at], [[], 60, T0 + HOUR + 2 * DAY]);
  await rejects(hall.stopTopup({ id: 'P1' }, DESK), 'NOT_FOUND');
});
