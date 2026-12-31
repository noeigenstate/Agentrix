import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, book, bookingOf, business, DAY, DESK, HOUR, memberOf, rejects, seeded, slot, statusOf, T0 } from './fixture.js';

test('[8.2, 8.5, 1.9] undo and redo are new versions that name the change they go back to', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  const [before, after] = [await hall.state({ rev: 1 }), await hall.state()];
  assert.deepEqual(await hall.undo(ANN), { rev: 3, changed: true, target: 2 });
  assert.deepEqual(business(await hall.state()), business(before));
  assert.deepEqual(await hall.redo(ANN), { rev: 4, changed: true, target: 2 });
  assert.deepEqual(business(await hall.state()), business(after));
  assert.deepEqual(await hall.undo(ANN), { rev: 5, changed: true, target: 2 });
  assert.deepEqual((await hall.history({ after: 2 })).map(({ op, target, actor }) => [op, target, actor]), [['undo', 2, 'ann'], ['redo', 2, 'ann'], ['undo', 2, 'ann']]);
  assert.deepEqual(await hall.state({ rev: 2 }), after);
});

test('[8.2] each actor has a stack of their own, last change first', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'A1' }, ANN);
  await hall.updateMember({ id: 'bob', name: 'B1' }, BOB);
  await hall.updateMember({ id: 'ann', tier: 'pro' }, ANN);
  assert.equal((await hall.undo(ANN)).target, 4);
  assert.equal((await hall.undo(ANN)).target, 2);
  await rejects(hall.undo(ANN), 'NOTHING');
  assert.deepEqual([(await memberOf(hall, 'ann')).name, (await memberOf(hall, 'bob')).name], ['Ann', 'B1']);
  assert.equal((await hall.redo(ANN)).target, 2);
  assert.equal((await hall.redo(ANN)).target, 4);
  await rejects(hall.redo(ANN), 'NOTHING');
  await rejects(hall.undo({ actor: 'cat' }), 'NOTHING');
});

test('[8.3] a named change can be undone out of turn, and redone in the order things were undone', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'A2' }, ANN);
  await hall.updateMember({ id: 'bob', name: 'B3' }, ANN);
  await hall.updateMachine({ id: 'saw', name: 'S4' }, ANN);
  assert.equal((await hall.undo({ ...ANN, rev: 2 })).target, 2);
  await rejects(hall.undo({ ...ANN, rev: 2 }), 'NOTHING');
  await rejects(hall.undo({ ...ANN, rev: 5 }), 'NOTHING');
  await rejects(hall.undo({ ...ANN, rev: 1 }), 'NOTHING');
  assert.equal((await hall.undo(ANN)).target, 4);
  assert.deepEqual([(await hall.redo(ANN)).target, (await hall.redo(ANN)).target], [4, 2]);
  assert.equal((await hall.undo(ANN)).target, 2);
  assert.equal((await hall.undo({ ...ANN, rev: 3 })).target, 3);
});

test('[8.4] only a change of one\'s own that really changed something clears what can be redone', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'A' }, ANN);
  await hall.undo(ANN);
  await hall.grant({ memberId: 'bob', points: 1 }, BOB);
  await hall.updateMember({ id: 'ann', name: 'Ann' }, ANN);
  await rejects(hall.grant({ memberId: 'cat', points: 1 }, ANN), 'NOT_FOUND');
  await hall.batch([{ op: 'grant', input: { memberId: 'ann', points: 1 } }], { ...ANN, dryRun: true });
  assert.equal((await hall.redo(ANN)).target, 2);
  await hall.undo(ANN);
  await hall.grant({ memberId: 'bob', points: 1 }, ANN);
  await rejects(hall.redo(ANN), 'NOTHING');
});

test('[8.6] undo keeps what others did to other fields', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await hall.cancel({ id: 'B1' }, ANN);
  await hall.updateBooking({ id: 'B1', note: 'call back' }, BOB);
  await hall.undo(ANN);
  const { status, note, closedAt, charged } = await bookingOf(hall, 'B1');
  assert.deepEqual([status, note, closedAt, charged], ['booked', 'call back', null, null]);
});

test('[8.6, 8.10] a field changed since, or a new thing touched since, blocks undo and keeps the stack', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'A' }, ANN);
  await hall.addMachine({ id: 'mill', name: 'Mill', rate: 1 }, ANN);
  await hall.updateMachine({ id: 'mill', rate: 2 }, BOB);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
  assert.equal((await memberOf(hall, 'ann')).name, 'A');
  await hall.updateMachine({ id: 'mill', rate: 1 }, BOB);
  assert.equal((await hall.undo(ANN)).target, 3);
  await hall.updateMember({ id: 'ann', name: 'C' }, BOB);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
});

test('[8.6, 2.5] a removed thing comes back unless someone added it again', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'saw', buffer: 30 }, DESK);
  await hall.removeMachine({ id: 'saw' }, ANN);
  await hall.undo(ANN);
  assert.deepEqual((await hall.state()).machines[1], { id: 'saw', name: 'Saw', rate: 7, buffer: 30, guarded: false });
  await hall.redo(ANN);
  await hall.addMachine({ id: 'saw', name: 'Saw', rate: 7, buffer: 30 }, BOB);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
});

test('[8.5, 4.1] undoing a cancellation takes back the offer it led to', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  const before = await hall.state();
  await hall.cancel({ id: 'B1' }, ANN);
  await hall.undo(ANN);
  assert.deepEqual(business(await hall.state()), business(before));
  await hall.redo(ANN);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['cancelled', 'offered']);
  await hall.confirm({ id: 'B2' }, BOB);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
});

test('[8.7] points and stock are given back by entries, whatever happened to the balance since', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 3 } });
  clock.time = T0 + 3 * HOUR;
  await hall.checkIn({ id: 'B1' }, DESK);
  await hall.finish({ id: 'B1' }, ANN);
  await hall.grant({ memberId: 'ann', points: 7 }, DESK);
  await hall.undo(ANN);
  await hall.redo(ANN);
  assert.deepEqual((await hall.ledger({ after: 6 })).map(({ ownerId, kind, amount, bookingId }) => [ownerId, kind, amount, bookingId]),
    [['ann', 'undo', 10, 'B1'], ['glue', 'undo', 3, 'B1'], ['ann', 'redo', -10, 'B1'], ['glue', 'redo', -3, 'B1']]);
  assert.equal((await memberOf(hall, 'ann')).balance, 997);
});

test('[8.8] undo may not take points that are spent or held, nor a slot or limit that is taken', async (t) => {
  const { hall } = await seeded(t);
  await hall.grant({ memberId: 'ann', points: -970 }, DESK);
  await hall.grant({ memberId: 'ann', points: 20 }, ANN);
  await book(hall, 3);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
  await hall.cancel({ id: 'B1' }, BOB);
  await book(hall, 3.5, 1, { memberId: 'bob' });
  await rejects(hall.undo(BOB), 'UNDO_CONFLICT');
  await hall.undo(ANN);
  assert.equal((await memberOf(hall, 'ann')).balance, 30);
});

test('[8.8] undo may not leave anything pointing at something that is gone', async (t) => {
  const { hall } = await seeded(t);
  await hall.addMember({ id: 'cat', name: 'Cat' }, ANN);
  await hall.grant({ memberId: 'cat', points: 5 }, DESK);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
  await hall.grant({ memberId: 'cat', points: -5 }, DESK);
  await hall.addTopup({ memberId: 'cat', points: 5, everyDays: 1, from: T0 + DAY, count: 1 }, DESK);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
  await hall.stopTopup({ id: 'P1' }, DESK);
  assert.equal((await hall.undo(ANN)).target, 2);
});

test('[8.9] nothing comes back after its time', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await hall.addTopup({ memberId: 'ann', points: 5, everyDays: 1, from: T0 + 3 * HOUR, count: 2 }, DESK);
  await hall.cancel({ id: 'B1' }, ANN);
  await hall.stopTopup({ id: 'P1' }, BOB);
  clock.time = T0 + 3 * HOUR;
  await rejects(hall.undo(BOB), 'UNDO_TOO_LATE');
  await hall.undo(ANN);
  await hall.redo(ANN);
  clock.time = T0 + 3.25 * HOUR;
  await rejects(hall.undo(ANN), 'UNDO_TOO_LATE');
  await book(hall, 3.5, 1, { memberId: 'bob' });
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
});

test('[8.2, 5.3, 8.6] what time did is not undone, and blocks undo of what it changed', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  clock.time = T0 + DAY;
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
  await rejects(hall.undo({ ...ANN, rev: 3 }), 'NOTHING');
});

test('[3.10, 8.5] numbers of undone bookings are not used again, and redo brings the number back', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  await hall.undo(ANN);
  assert.equal((await book(hall, 5)).id, 'B2');
  await hall.redo(ANN);
  assert.deepEqual((await hall.state()).bookings.map(({ id }) => id), ['B1', 'B2']);
});

test('[8.11, 4.1] a slot freed by undo is offered in the undo itself', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  const { rev } = await hall.undo(ANN);
  assert.deepEqual([(await hall.state()).rev, await statusOf(hall, 'B1', 'B2')], [rev, [null, 'offered']]);
  assert.deepEqual((await hall.notices({ after: 1 })).map(({ rev: at, memberId, from, to }) => [at, memberId, from, to]), [[rev, 'bob', 'waiting', 'offered']]);
  await hall.redo(ANN);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['booked', 'waiting']);
});

test('[8.5, 6.2] undoing a closure gives bookings their old place and price back, unlike lifting it', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await hall.updateMachine({ id: 'laser', rate: 99 }, DESK);
  await hall.addClosure({ machineId: 'laser', start: T0 + 3 * HOUR, end: T0 + 9 * HOUR }, ANN);
  await hall.undo(ANN);
  const { status, cost } = await bookingOf(hall, 'B1');
  assert.deepEqual([status, cost, (await hall.state()).closures], ['booked', 40, []]);
  assert.equal((await hall.addClosure({ machineId: 'saw', start: T0, end: T0 + HOUR }, DESK)).closure.id, 'C2');
});

test('[8.10] a batch, a series and its cancellation are one step each', async (t) => {
  const { hall } = await seeded(t);
  const start = business(await hall.state());
  await hall.bookSeries({ ...slot(3, 1, { memberId: 'bob' }), everyDays: 1, count: 3 }, ANN);
  const booked = business(await hall.state());
  await hall.cancelSeries({ seriesId: 'S1' }, ANN);
  await hall.batch([{ op: 'grant', input: { memberId: 'ann', points: 5 } }, { op: 'grant', input: { memberId: 'bob', points: 5 } }], ANN);
  await hall.undo(ANN);
  await hall.undo(ANN);
  assert.deepEqual(business(await hall.state()), booked);
  await hall.undo(ANN);
  assert.deepEqual(business(await hall.state()), start);
});

test('[7.5, 8.5] a booking taken away by undo is reported with an empty status', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await hall.undo(DESK);
  assert.deepEqual((await hall.notices()).map(({ from, to }) => [from, to]), [[null, 'booked'], ['booked', null]]);
});
