import test from 'node:test';
import assert from 'node:assert/strict';
import { book, DAY, DESK, HOUR, memberOf, open, rejects, seeded, slot, T0 } from './fixture.js';

test('[1.1, 8.1, 14.1] an empty folder opens at version 0 with every list empty', async (t) => {
  const { hall } = await open(t);
  assert.deepEqual(await hall.state(), {
    rev: 0, at: 0, members: [], machines: [], materials: [], certs: [], rates: [], allowances: [], topups: [], closures: [], bookings: [], drafts: [],
  });
});

test('[2.1, 14.1] defaults, zero balances and ASCII order in the lists', async (t) => {
  const { hall } = await open(t);
  for (const id of ['b', 'B', '10', '9']) await hall.addMember({ id, name: `n${id}` }, DESK);
  await hall.addMachine({ id: 'm', name: 'M', rate: 3 }, DESK);
  await hall.addMaterial({ id: 'x', name: 'X' }, DESK);
  const { members, machines, materials } = await hall.state();
  assert.deepEqual(members.map(({ id }) => id), ['10', '9', 'B', 'b']);
  assert.deepEqual(members[0], { id: '10', name: 'n10', tier: 'basic', balance: 0, held: 0 });
  assert.deepEqual(machines, [{ id: 'm', name: 'M', rate: 3, buffer: 0, guarded: false }]);
  assert.deepEqual(materials, [{ id: 'x', name: 'X', stock: 0, reserved: 0 }]);
});

test('[1.4] ids: words like constructor are fine, one id can name one thing of each kind, system is not allowed', async (t) => {
  const { hall } = await open(t);
  await hall.addMember({ id: 'constructor', name: 'C' }, { actor: 'toString' });
  await hall.addMachine({ id: 'constructor', name: 'C', rate: 1 }, DESK);
  await hall.addMaterial({ id: 'constructor', name: 'C' }, DESK);
  await hall.restock({ materialId: 'constructor', qty: 3 }, DESK);
  await hall.grant({ memberId: 'constructor', points: 9 }, DESK);
  const { booking } = await hall.book(slot(3, 1, { memberId: 'constructor', machineId: 'constructor', materials: { constructor: 2 } }), DESK);
  assert.deepEqual(booking.materials, { constructor: 2 });
  assert.equal((await hall.state()).materials[0].reserved, 2);
  await rejects(hall.addMember({ id: 'system', name: 'S' }, DESK), 'INVALID');
  await rejects(hall.addMember({ id: 'x', name: 'S' }, { actor: 'system' }), 'INVALID');
  await rejects(hall.addMachine({ id: '_x', name: 'S', rate: 1 }, DESK), 'INVALID');
  await rejects(hall.addMachine({ id: 'x'.repeat(33), name: 'S', rate: 1 }, DESK), 'INVALID');
});

test('[1.5] names of 1 to 60 characters without outer blanks or control characters', async (t) => {
  const { hall } = await open(t);
  for (const name of ['', ' a', 'a ', 'a\tb', 'a\u007f', 'x'.repeat(61), 5, null]) await rejects(hall.addMember({ id: 'm', name }, DESK), 'INVALID');
  assert.equal((await hall.addMember({ id: 'm', name: 'x'.repeat(60) }, DESK)).rev, 1);
});

test('[1.7] unknown, missing, null and loosely typed fields are INVALID; undefined counts as absent', async (t) => {
  const { hall } = await seeded(t);
  for (const input of [
    { id: 'new', name: 'N', rate: 1, colour: 'red' }, { id: 'new', name: 'N' }, { id: 'new', name: 'N', rate: '1' }, { id: 'new', name: 'N', rate: 1.5 },
    { id: 'new', name: 'N', rate: 1, buffer: null }, { id: 'new', name: 'N', rate: 1, buffer: 20 }, { id: 'new', name: 'N', rate: 10001 }, [], null,
  ]) await rejects(hall.addMachine(input, DESK), 'INVALID');
  assert.deepEqual(await hall.addMachine({ id: 'new', name: 'N', rate: 1, buffer: undefined }, DESK), { rev: 2, changed: true });
});

test('[1.8] actor is required, and base only goes where it is allowed', async (t) => {
  const { hall } = await seeded(t);
  await rejects(hall.grant({ memberId: 'ann', points: 1 }, {}), 'INVALID');
  await rejects(hall.grant({ memberId: 'ann', points: 1 }), 'INVALID');
  await rejects(hall.grant({ memberId: 'ann', points: 1 }, { actor: 'desk', base: 1 }), 'INVALID');
  await rejects(hall.grant({ memberId: 'ann', points: 1 }, { actor: 'desk', dryRun: true }), 'INVALID');
  assert.equal((await hall.state()).rev, 1);
});

test('[1.9, 2.3] an update that changes nothing reports the current version and makes none', async (t) => {
  const { hall } = await seeded(t);
  assert.deepEqual(await hall.updateMember({ id: 'ann', name: 'Ann', tier: 'basic' }, DESK), { rev: 1, changed: false });
  assert.deepEqual(await hall.updateMember({ id: 'ann', tier: 'pro' }, DESK), { rev: 2, changed: true });
  await rejects(hall.updateMember({ id: 'ann' }, DESK), 'INVALID');
  await rejects(hall.updateMember({ id: 'nobody', name: 'N' }, DESK), 'NOT_FOUND');
});

test('[1.10] arguments are taken when the call is made and results are the caller\'s own', async (t) => {
  const { hall } = await seeded(t);
  const input = slot(3, 1, { materials: { glue: 2 } });
  const pending = hall.book(input, DESK);
  input.materials.glue = 9;
  input.memberId = 'bob';
  const { booking } = await pending;
  assert.deepEqual([booking.memberId, booking.materials], ['ann', { glue: 2 }]);
  booking.materials.glue = 7;
  const seen = await hall.state();
  seen.bookings[0].materials.glue = 8;
  seen.members.length = 0;
  assert.deepEqual((await hall.state()).bookings[0].materials, { glue: 2 });
  assert.equal((await hall.state()).members.length, 2);
});

test('[2.2, 1.3] adding an id twice is EXISTS and leaves nothing behind', async (t) => {
  const { hall } = await seeded(t);
  const before = await hall.state();
  await rejects(hall.addMember({ id: 'ann', name: 'Other' }, DESK), 'EXISTS');
  await rejects(hall.addMachine({ id: 'saw', name: 'Other', rate: 1 }, DESK), 'EXISTS');
  await rejects(hall.addMaterial({ id: 'glue', name: 'Other' }, DESK), 'EXISTS');
  assert.deepEqual(await hall.state(), before);
});

test('[2.3, 3.4] a new rate or tier leaves the price of what is already booked', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await hall.updateMachine({ id: 'laser', rate: 50 }, DESK);
  await hall.updateMember({ id: 'ann', tier: 'pro' }, DESK);
  assert.equal((await hall.state()).bookings[0].cost, 40);
  assert.equal((await book(hall, 5)).cost, 160);
});

test('[2.4, 3.6] a buffer that makes booked slots collide is refused, one that fits is kept', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 4.5);
  await rejects(hall.updateMachine({ id: 'laser', buffer: 45 }, DESK), 'BUSY');
  assert.equal((await hall.updateMachine({ id: 'laser', buffer: 30 }, DESK)).changed, true);
  await rejects(hall.book(slot(5.75), DESK), 'BUSY');
  await rejects(hall.book(slot(1.75), DESK), 'BUSY');
});

test('[2.5] things still in use cannot be removed', async (t) => {
  const { hall } = await seeded(t);
  await rejects(hall.removeMember({ id: 'ann' }, DESK), 'IN_USE');
  await rejects(hall.removeMaterial({ id: 'glue' }, DESK), 'IN_USE');
  await hall.batch([
    { op: 'grant', input: { memberId: 'ann', points: -1000 } }, { op: 'certify', input: { memberId: 'ann', machineId: 'saw', until: T0 + DAY } },
    { op: 'setRate', input: { machineId: 'laser', rate: 1, from: T0 + DAY } },
  ], DESK);
  await rejects(hall.removeMember({ id: 'ann' }, DESK), 'IN_USE');
  await rejects(hall.removeMachine({ id: 'saw' }, DESK), 'IN_USE');
  await rejects(hall.removeMachine({ id: 'laser' }, DESK), 'IN_USE');
  await hall.uncertify({ memberId: 'ann', machineId: 'saw' }, DESK);
  await hall.removeMember({ id: 'ann' }, DESK);
  await hall.removeMachine({ id: 'saw' }, DESK);
  await rejects(hall.removeMember({ id: 'ann' }, DESK), 'NOT_FOUND');
});

test('[2.5] a finished booking still counts as use, for its payer and its materials too', async (t) => {
  const { hall } = await seeded(t);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 100 }, DESK);
  await book(hall, 3, 1, { payerId: 'bob', materials: { glue: 1 } });
  await hall.cancel({ id: 'B1' }, DESK);
  await hall.denyPayer({ payerId: 'bob', memberId: 'ann' }, DESK);
  await hall.grant({ memberId: 'bob', points: -1000 }, DESK);
  await hall.restock({ materialId: 'glue', qty: -20 }, DESK);
  await rejects(hall.removeMember({ id: 'bob' }, DESK), 'IN_USE');
  await rejects(hall.removeMaterial({ id: 'glue' }, DESK), 'IN_USE');
  await rejects(hall.removeMachine({ id: 'laser' }, DESK), 'IN_USE');
});

test('[2.6, 3.6, 3.8] a guarded machine needs a certificate that lasts to the end of the booking', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'laser', guarded: true }, DESK);
  await rejects(hall.book(slot(3), DESK), 'CERT');
  await rejects(hall.certify({ memberId: 'ann', machineId: 'laser', until: T0 }, DESK), 'TOO_LATE');
  await hall.certify({ memberId: 'ann', machineId: 'laser', until: T0 + 4 * HOUR }, DESK);
  await rejects(hall.book(slot(3.25), DESK), 'CERT');
  assert.equal((await book(hall, 3)).status, 'booked');
  await hall.certify({ memberId: 'ann', machineId: 'laser', until: T0 + 9 * HOUR }, DESK);
  assert.deepEqual((await hall.state()).certs, [{ memberId: 'ann', machineId: 'laser', until: T0 + 9 * HOUR }]);
  await rejects(hall.uncertify({ memberId: 'bob', machineId: 'laser' }, DESK), 'NOT_FOUND');
});

test('[2.7, 2.8, 3.4] the price follows the rate in force when the booking starts, not when it is made', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.setRate({ machineId: 'laser', rate: 20, from: T0 + 5 * HOUR }, DESK);
  await hall.setRate({ machineId: 'laser', rate: 30, from: T0 + 8 * HOUR }, DESK);
  assert.deepEqual([(await book(hall, 4, 2)).cost, (await book(hall, 6, 1)).cost], [80, 80]);
  assert.equal((await book(hall, 8, 1, { memberId: 'bob' })).cost, 96);
  await hall.setRate({ machineId: 'laser', rate: 40, from: T0 + 8 * HOUR }, DESK);
  assert.equal((await book(hall, 9, 1, { memberId: 'bob' })).cost, 128);
  clock.time = T0 + 2 * HOUR;
  assert.equal((await book(hall, 3, 1, { memberId: 'bob' })).cost, 32);
});

test('[2.7] a rate change is planned ahead, replaced in place and cannot be cleared once it holds', async (t) => {
  const { hall, clock } = await seeded(t);
  await rejects(hall.setRate({ machineId: 'laser', rate: 20, from: T0 }, DESK), 'TOO_LATE');
  await rejects(hall.setRate({ machineId: 'laser', rate: 20, from: T0 + 1 }, DESK), 'INVALID');
  await hall.setRate({ machineId: 'laser', rate: 20, from: T0 + HOUR }, DESK);
  await hall.setRate({ machineId: 'laser', rate: 25, from: T0 + HOUR }, DESK);
  assert.deepEqual((await hall.state()).rates, [{ machineId: 'laser', from: T0 + HOUR, rate: 25 }]);
  await rejects(hall.clearRate({ machineId: 'laser', from: T0 + 2 * HOUR }, DESK), 'NOT_FOUND');
  clock.time = T0 + HOUR;
  await rejects(hall.clearRate({ machineId: 'laser', from: T0 + HOUR }, DESK), 'TOO_LATE');
});

test('[2.9, 3.1, 3.5] a payer holds and pays the points, the tier and the quota stay the member\'s', async (t) => {
  const { hall, clock } = await seeded(t);
  await rejects(hall.book(slot(3, 1, { payerId: 'bob' }), DESK), 'PAYER');
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 90 }, DESK);
  assert.equal((await book(hall, 3, 1, { payerId: 'bob' })).cost, 40);
  await book(hall, 4, 1, { payerId: 'bob' });
  assert.deepEqual([(await memberOf(hall, 'ann')).held, (await memberOf(hall, 'bob')).held], [0, 80]);
  await rejects(hall.book(slot(5, 1, { payerId: 'bob' }), DESK), 'QUOTA');
  clock.time = T0 + 3.5 * HOUR;
  assert.deepEqual([(await memberOf(hall, 'ann')).balance, (await memberOf(hall, 'bob')).balance], [1000, 980]);
});

test('[2.9, 3.8] a sponsored total may reach the limit but not pass it, and the limit may not drop below it', async (t) => {
  const { hall } = await seeded(t);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 80 }, DESK);
  await book(hall, 3, 1, { payerId: 'bob' });
  await rejects(hall.book(slot(4, 1.25, { payerId: 'bob' }), DESK), 'PAYER');
  await book(hall, 4, 1, { payerId: 'bob' });
  await rejects(hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 79 }, DESK), 'IN_USE');
  await rejects(hall.denyPayer({ payerId: 'bob', memberId: 'ann' }, DESK), 'IN_USE');
  await rejects(hall.denyPayer({ payerId: 'ann', memberId: 'bob' }, DESK), 'NOT_FOUND');
  await rejects(hall.allowPayer({ payerId: 'ann', memberId: 'ann', limit: 79 }, DESK), 'INVALID');
  await hall.cancel({ id: 'B1' }, DESK);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 40 }, DESK);
});

test('[1.11] the order of errors: input before lookup, lookup before rules', async (t) => {
  const { hall } = await seeded(t);
  await rejects(hall.book({ ...slot(-3), memberId: 'nobody', start: 1 }, DESK), 'INVALID');
  await rejects(hall.book(slot(-3, 1, { memberId: 'nobody' }), DESK), 'NOT_FOUND');
  await rejects(hall.book(slot(-3, 1, { materials: { tape: 1 } }), DESK), 'NOT_FOUND');
  await rejects(hall.book(slot(-3), DESK), 'TOO_LATE');
  assert.deepEqual((await hall.state()).bookings, []);
});
