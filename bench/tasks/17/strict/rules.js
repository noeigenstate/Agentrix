import test from 'node:test';
import assert from 'node:assert/strict';
import { HallError } from '../src/index.js';
import { ANN, BOB, book, bookingOf, DAY, DESK, HOUR, memberOf, MIN, open, rejects, seeded, slot, SLOT, statusOf, T0 } from './fixture.js';

const move = (hall, id, from, hours = 1) => hall.move({ id, start: T0 + from * HOUR, end: T0 + (from + hours) * HOUR }, DESK);
const close = (hall, from, to, opts = DESK) => hall.addClosure({ machineId: 'laser', start: T0 + from * HOUR, end: T0 + to * HOUR }, opts);
const pairs = (rows, ...names) => rows.map((row) => names.map((name) => row[name]));

test('[1.2] failures are HallError, from opening too', async (t) => {
  const { hall } = await seeded(t);
  assert.ok(await rejects(hall.cancel({ id: 'B1' }, ANN), 'NOT_FOUND') instanceof HallError);
  assert.ok(await rejects(open(t, { dir: 5 }), 'INVALID') instanceof HallError);
});

test('[1.7, 1.8] every write refuses an extra field and a missing one', async (t) => {
  const { hall } = await seeded(t), at = T0 + DAY;
  const inputs = {
    addMember: { id: 'c', name: 'C' }, addMachine: { id: 'c', name: 'C', rate: 1 }, addMaterial: { id: 'c', name: 'C' }, updateMember: { id: 'ann', name: 'C' },
    removeMember: { id: 'ann' }, certify: { memberId: 'ann', machineId: 'saw', until: at }, uncertify: { memberId: 'ann', machineId: 'saw' },
    setRate: { machineId: 'saw', rate: 1, from: at }, clearRate: { machineId: 'saw', from: at }, allowPayer: { payerId: 'ann', memberId: 'bob', limit: 1 },
    denyPayer: { payerId: 'ann', memberId: 'bob' }, book: slot(3), bookSeries: { ...slot(3), everyDays: 1, count: 2 }, move: { id: 'B1', start: at, end: at + SLOT },
    updateBooking: { id: 'B1', note: '' }, cancel: { id: 'B1' }, cancelSeries: { seriesId: 'S1' }, checkIn: { id: 'B1' }, finish: { id: 'B1' }, confirm: { id: 'B1' },
    addClosure: { machineId: 'saw', start: at, end: at + SLOT }, removeClosure: { id: 'C1' }, grant: { memberId: 'ann', points: 1 }, restock: { materialId: 'glue', qty: 1 },
    transfer: { fromId: 'ann', toId: 'bob', points: 1 }, addTopup: { memberId: 'ann', points: 1, everyDays: 1, from: at, count: 1 }, stopTopup: { id: 'P1' },
    saveDraft: { id: 'd', steps: [{ op: 'cancel', input: {} }] }, dropDraft: { id: 'd' }, applyDraft: { id: 'd' },
  };
  for (const [op, input] of Object.entries(inputs)) {
    await rejects(hall[op]({ ...input, extra: 1 }, DESK), 'INVALID');
    await rejects(hall[op]({ ...input, [Object.keys(input)[0]]: undefined }, DESK), 'INVALID');
    await rejects(hall[op](input, { ...DESK, extra: 1 }), 'INVALID');
  }
  assert.equal((await hall.state()).rev, 1);
});

test('[1.10, 9.9] steps of a batch and of a draft are taken when the call is made', async (t) => {
  const { hall } = await seeded(t), steps = [{ op: 'grant', input: { memberId: 'ann', points: 5 } }];
  const calls = [hall.batch(steps, DESK), hall.saveDraft({ id: 'd', steps }, DESK)];
  steps[0].input.points = 500;
  steps.push(steps[0]);
  await Promise.all(calls);
  await hall.applyDraft({ id: 'd' }, DESK);
  assert.equal((await memberOf(hall, 'ann')).balance, 1010);
});

test('[2.5, 8.5] once a booking is undone it no longer keeps its member', async (t) => {
  const { hall } = await open(t);
  await hall.batch([{ op: 'addMember', input: { id: 'ann', name: 'A' } }, { op: 'addMachine', input: { id: 'laser', name: 'L', rate: 0 } }], DESK);
  await book(hall, 3, 1, {}, ANN);
  await rejects(hall.removeMember({ id: 'ann' }, DESK), 'IN_USE');
  await hall.undo(ANN);
  await hall.removeMember({ id: 'ann' }, DESK);
  await rejects(hall.redo(ANN), 'UNDO_CONFLICT');
});

test('[2.8, 3.11, 3.14, 4.2] moves, series and offers all use the rate of the day they fall on', async (t) => {
  const { hall } = await seeded(t);
  await hall.setRate({ machineId: 'laser', rate: 20, from: T0 + DAY }, DESK);
  const { bookings } = await hall.bookSeries({ ...slot(3, 1, { memberId: 'bob' }), everyDays: 1, count: 2 }, DESK);
  assert.deepEqual(pairs(bookings, 'cost'), [[32], [64]]);
  await book(hall, 5);
  assert.equal((await move(hall, 'B3', 29)).booking.cost, 80);
  await book(hall, 27, 1, { wait: true });
  await hall.cancel({ id: 'B2' }, DESK);
  assert.equal((await bookingOf(hall, 'B4')).cost, 80);
  await hall.clearRate({ machineId: 'laser', from: T0 + DAY }, DESK);
  assert.equal((await bookingOf(hall, 'B4')).cost, 80);
});

test('[2.9, 3.11, 3.13, 7.4] a payer\'s limit binds a move, and the late fee is the payer\'s', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 50 }, DESK);
  await book(hall, 3, 1, { payerId: 'bob' });
  await rejects(move(hall, 'B1', 3, 1.5), 'PAYER');
  await move(hall, 'B1', 3, 1.25);
  clock.time = T0 + 2 * HOUR;
  await hall.cancel({ id: 'B1' }, DESK);
  assert.deepEqual(pairs(await hall.ledger({ after: 3 }), 'ownerId', 'amount', 'bookingId'), [['bob', -25, 'B1']]);
});

test('[2.9, 4.1, 4.2] a raised limit makes as many offers as it covers', async (t) => {
  const { hall } = await seeded(t);
  for (const from of [3, 4, 5]) await book(hall, from, 1, { payerId: 'bob', wait: true });
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 40 }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['offered', 'waiting', 'waiting']);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 500 }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['offered', 'offered', 'waiting']);
});

test('[3.6] the buffer holds on both sides of a booking but not against closures', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'laser', buffer: 30 }, DESK);
  await book(hall, 5, 1, { memberId: 'bob' });
  await rejects(hall.book(slot(3.75), DESK), 'BUSY');
  await book(hall, 3.5);
  await rejects(hall.book(slot(6.25, 0.25), DESK), 'BUSY');
  await close(hall, 6, 6.5);
  await book(hall, 6.5, 0.5);
});

test('[3.12, 4.1] asking for less lets the next in line have it, in the same change', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 15 } });
  await book(hall, 5, 1, { memberId: 'bob', materials: { glue: 6 }, wait: true });
  await hall.updateBooking({ id: 'B2', materials: { glue: 99 } }, DESK);
  await hall.updateBooking({ id: 'B2', materials: { glue: 8 } }, DESK);
  assert.deepEqual(await statusOf(hall, 'B2'), ['waiting']);
  const { rev } = await hall.updateBooking({ id: 'B1', materials: { glue: 12 } }, DESK);
  assert.deepEqual([(await hall.state()).rev, await statusOf(hall, 'B2')], [rev, ['offered']]);
});

test('[3.11, 4.1] a move hands its old slot to the queue', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3.5, 1, { memberId: 'bob', wait: true });
  await move(hall, 'B1', 3.25, 0.5);
  assert.deepEqual(await statusOf(hall, 'B2'), ['waiting']);
  await move(hall, 'B1', 2.5);
  assert.deepEqual(await statusOf(hall, 'B2'), ['offered']);
});

test('[3.13, 3.3] an offer or a place in the queue is given up for free at the last minute', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 1);
  await book(hall, 1, 1, { memberId: 'bob', wait: true });
  await book(hall, 1, 1, { wait: true });
  clock.time = T0 + 50 * MIN;
  await hall.cancel({ id: 'B1' }, DESK);
  const { booking } = await hall.cancel({ id: 'B2' }, DESK);
  assert.deepEqual([booking.cost, booking.charged, booking.offerUntil], [32, 0, null]);
  assert.deepEqual((({ status, cost, charged }) => [status, cost, charged])((await hall.cancel({ id: 'B3' }, DESK)).booking), ['cancelled', 40, 0]);
});

test('[3.14, 3.10] a series with nothing made tells the first reason and uses no numbers', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, { memberId: 'bob' });
  await book(hall, 60);
  await book(hall, 62);
  const series = { ...slot(3), everyDays: 1, count: 3, onBusy: 'skip' };
  await rejects(hall.bookSeries(series, DESK), 'BUSY');
  await rejects(hall.bookSeries({ ...series, ...slot(5) }, DESK), 'QUOTA');
  await hall.updateMachine({ id: 'saw', guarded: true }, DESK);
  for (const onBusy of ['skip', 'wait']) await rejects(hall.bookSeries({ ...series, machineId: 'saw', onBusy }, DESK), 'CERT');
  await hall.updateMember({ id: 'ann', tier: 'pro' }, DESK);
  const { seriesId, bookings } = await hall.bookSeries(series, DESK);
  assert.deepEqual([seriesId, pairs(bookings, 'id')], ['S1', [['B4'], ['B5']]]);
});

test('[3.16, 5.2] one booking ends and the next checks in at the same instant', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 4, 1, { memberId: 'bob' });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  clock.time = T0 + 4 * HOUR;
  assert.equal((await hall.checkIn({ id: 'B2' }, BOB)).booking.status, 'active');
  assert.deepEqual(await statusOf(hall, 'B1'), ['done']);
});

test('[3.17, 4.1] finishing on the quarter charges no extra one, and the rest of the slot is offered', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 2);
  await book(hall, 4, 1, { memberId: 'bob', wait: true });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, ANN);
  clock.time += 2 * SLOT;
  assert.equal((await hall.finish({ id: 'B1' }, ANN)).booking.charged, 20);
  assert.deepEqual([(await bookingOf(hall, 'B2')).status, (await bookingOf(hall, 'B2')).offerUntil], ['offered', T0 + 4 * HOUR]);
});

test('[4.2, 3.7] offers count towards the quota as they are made', async (t) => {
  const { hall } = await seeded(t);
  await hall.grant({ memberId: 'ann', points: -1000 }, DESK);
  for (const from of [3, 4, 5]) await book(hall, from, 1, { wait: true });
  await hall.grant({ memberId: 'ann', points: 1000 }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['offered', 'offered', 'waiting']);
  await hall.cancel({ id: 'B1' }, DESK);
  assert.deepEqual(await statusOf(hall, 'B3'), ['offered']);
});

test('[4.2, 5.1, 5.3] what starts at the very moment of the change is not offered; what starts later is', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 2);
  await book(hall, 3.25, 1, { memberId: 'bob', wait: true });
  await book(hall, 3.5, 1, { memberId: 'bob', wait: true });
  clock.time = T0 + 3.25 * HOUR;
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['missed', 'expired', 'offered']);
  assert.equal((await bookingOf(hall, 'B3')).offerUntil, T0 + 3.5 * HOUR);
  assert.deepEqual(pairs(await hall.history({ after: 4 }), 'op', 'at'), [['miss', clock.time], ['expire', clock.time]]);
});

test('[6.1, 6.3, 3.10] closures may overlap and touch; a refused one uses no number and moves nothing', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 1);
  await book(hall, 2);
  clock.time = T0 + HOUR;
  await rejects(close(hall, 1.5, 3), 'BUSY');
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['booked', 'booked']);
  assert.equal((await close(hall, 3, 4)).closure.id, 'C1');
  assert.equal((await close(hall, 3, 5)).closure.id, 'C2');
  assert.deepEqual(await statusOf(hall, 'B2'), ['booked']);
  await hall.removeClosure({ id: 'C2' }, DESK);
  await rejects(hall.book(slot(3.5), DESK), 'BUSY');
});

test('[6.2, 4.2] a booking sent back to the queue stands before everyone with a higher number', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  await close(hall, 3, 3.25);
  await hall.updateBooking({ id: 'B2', note: 'me first' }, BOB);
  await hall.removeClosure({ id: 'C1' }, DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['offered', 'waiting']);
});

test('[6.2, 3.4] sent back and offered again, a booking is priced anew', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await close(hall, 3, 4);
  await hall.updateMachine({ id: 'laser', rate: 3 }, DESK);
  await hall.updateMember({ id: 'ann', tier: 'pro' }, DESK);
  await hall.removeClosure({ id: 'C1' }, DESK);
  assert.equal((await bookingOf(hall, 'B1')).cost, 10);
});

test('[7.6, 5.3] top-ups that fell behind are paid round by round between other changes', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.addTopup({ memberId: 'ann', points: 7, everyDays: 1, from: T0 + HOUR, count: 3 }, DESK);
  await book(hall, 26);
  clock.time = T0 + 9 * DAY;
  assert.deepEqual(pairs(await hall.ledger({ ownerId: 'ann', after: 1 }), 'kind', 'at'),
    [['topup', T0 + HOUR], ['topup', T0 + 25 * HOUR], ['charge', T0 + 26.25 * HOUR], ['topup', T0 + 49 * HOUR]]);
});

test('[14.5, 14.6] statements and usage add up across neighbouring spans', async (t) => {
  const { hall, clock } = await seeded(t);
  for (const from of [1, 3, 5]) {
    await book(hall, from, 0.75, { memberId: 'bob' });
    clock.time = T0 + (from + 1) * HOUR;
    await hall.transfer({ fromId: 'ann', toId: 'bob', points: 10 }, DESK);
  }
  const cuts = [T0, T0 + 1.25 * HOUR, T0 + 4 * HOUR, T0 + DAY];
  const parts = await Promise.all(cuts.slice(1).map((to, index) => hall.statement({ memberId: 'bob', from: cuts[index], to })));
  assert.deepEqual([parts[0].opening, parts[2].closing], [0, 994]);
  parts.slice(1).forEach((part, index) => assert.equal(part.opening, parts[index].closing));
  const usage = await Promise.all(cuts.slice(1).map((to, index) => hall.usage({ from: cuts[index], to })));
  assert.deepEqual(usage.map(([{ missed, points }]) => [missed, points]), [[0, 0], [2, 24], [1, 12]]);
});

test('[9.6, 9.7] every write of sections 2, 3, 4, 6 and 7 can be a step', async (t) => {
  const { hall } = await seeded(t), at = T0 + DAY;
  const steps = [
    ['addMember', { id: 'cat', name: 'C' }], ['updateMember', { id: 'cat', tier: 'pro' }], ['removeMember', { id: 'cat' }], ['addMachine', { id: 'mill', name: 'M', rate: 1 }],
    ['updateMachine', { id: 'mill', rate: 2 }], ['removeMachine', { id: 'mill' }], ['addMaterial', { id: 'tape', name: 'T' }], ['updateMaterial', { id: 'tape', name: 'TT' }],
    ['removeMaterial', { id: 'tape' }], ['certify', { memberId: 'ann', machineId: 'saw', until: at }], ['uncertify', { memberId: 'ann', machineId: 'saw' }],
    ['setRate', { machineId: 'saw', rate: 1, from: at }], ['clearRate', { machineId: 'saw', from: at }], ['allowPayer', { payerId: 'ann', memberId: 'bob', limit: 9 }],
    ['denyPayer', { payerId: 'ann', memberId: 'bob' }], ['book', slot(3)], ['move', { id: 'B1', start: T0 + 4 * HOUR, end: T0 + 5 * HOUR }], ['updateBooking', { id: 'B1', note: 'n' }],
    ['cancel', { id: 'B1' }], ['bookSeries', { ...slot(3), everyDays: 1, count: 2 }], ['cancelSeries', { seriesId: 'S1' }], ['addClosure', { machineId: 'saw', start: T0, end: at }],
    ['removeClosure', { id: 'C1' }], ['grant', { memberId: 'ann', points: 1 }], ['transfer', { fromId: 'ann', toId: 'bob', points: 1 }], ['restock', { materialId: 'glue', qty: 1 }],
    ['addTopup', { memberId: 'ann', points: 1, everyDays: 1, from: at, count: 1 }], ['stopTopup', { id: 'P1' }],
  ].map(([op, input]) => ({ op, input }));
  const { rev, results } = await hall.batch(steps, DESK);
  assert.deepEqual([rev, results.length, results[15].booking.status, results[19].bookings.length, results[21].closure.id, results[26].topup.left], [2, 28, 'cancelled', 2, 'C1', 1]);
  for (const op of ['confirm', 'checkIn', 'finish']) await rejects(hall.batch([{ op, input: { id: 'B1' } }], DESK), 'STATE', { index: 0 });
});
