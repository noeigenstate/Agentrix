// Longer stories that need several parts of the hall to agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, book, bookingOf, business, DAY, DESK, everything, HOUR, memberOf, open, rejects, seeded, slot, SLOT, statusOf, T0 } from './fixture.js';

const people = ['ann', 'bob', 'cat'], machines = ['laser', 'saw'];

// The same numbers on every run.
function dice(seed) {
  let value = seed;
  return (below) => {
    value = (Math.imul(value, 1103515245) + 12345) >>> 0;
    return Math.floor((value / 2 ** 32) * below);
  };
}

function randomStep(roll, hours, open) {
  const person = people[roll(3)], { id } = open[roll(open.length)] ?? { id: 'B1' };
  const at = { start: T0 + (Math.floor(hours) + 1 + roll(9)) * HOUR, machineId: machines[roll(2)] };
  const time = { ...at, end: at.start + (1 + roll(8)) * SLOT };
  const steps = [
    ['book', { memberId: person, ...time, wait: true, materials: roll(2) ? { glue: 1 + roll(6) } : {} }],
    ['book', { memberId: person, payerId: people[roll(3)], ...time, wait: true }],
    ['cancel', { id }], ['confirm', { id }], ['confirm', { id }], ['checkIn', { id }], ['finish', { id }], ['finish', { id }],
    ['move', { id, ...time }], ['updateBooking', { id, note: `n${roll(9)}` }],
    ['grant', { memberId: person, points: roll(120) - 50 }], ['restock', { materialId: 'glue', qty: roll(9) - 3 }],
    ['updateMachine', { id: at.machineId, rate: roll(20), buffer: 15 * roll(3) }], ['addClosure', time],
    ['certify', { memberId: person, machineId: 'saw', until: time.end }], ['transfer', { fromId: person, toId: people[roll(3)], points: 1 + roll(40) }],
    ['undo'], ['undo'], ['undo'], ['redo'], ['redo'],
  ];
  return steps[roll(steps.length)];
}

async function randomHall(t, seed, count) {
  const place = await seeded(t), { hall, clock } = place, roll = dice(seed);
  await hall.batch([
    { op: 'addMember', input: { id: 'cat', name: 'Cat' } }, { op: 'grant', input: { memberId: 'cat', points: 200 } }, { op: 'updateMachine', input: { id: 'saw', guarded: true } },
    { op: 'allowPayer', input: { payerId: 'bob', memberId: 'ann', limit: 90 } }, { op: 'addTopup', input: { memberId: 'cat', points: 9, everyDays: 1, from: T0 + HOUR, count: 9 } },
  ], DESK);
  const outcomes = new Set();
  for (let index = 0; index < count; index += 1) {
    const unfinished = (await hall.state()).bookings.filter(({ closedAt }) => closedAt === null);
    const [op, input] = randomStep(roll, (clock.time - T0) / HOUR, unfinished), opts = { actor: people[roll(3)] };
    if (op === 'checkIn') clock.time = Math.max(clock.time, (unfinished.find(({ id }) => id === input.id)?.start ?? 0) - SLOT);
    outcomes.add(await (input ? hall[op](input, opts) : hall[op](opts)).then(() => op, (error) => {
      assert.match(error.code ?? error.stack, /^[A-Z_]+$/);
      return error.code;
    }));
    clock.time += roll(3) * 5 * 60_000;
  }
  return { ...place, outcomes };
}

function checkVersion({ members, machines: all, materials, certs, closures, bookings, allowances, rev }, ledger) {
  const holding = bookings.filter(({ status }) => ['offered', 'booked', 'active'].includes(status)), where = `version ${rev}`;
  const total = (rows, amount) => rows.reduce((sum, row) => sum + amount(row), 0);
  const entered = (account, id) => total(ledger.filter((row) => row.rev <= rev && row.account === account && row.ownerId === id), (row) => row.amount);
  for (const { id, balance, held } of members) {
    assert.deepEqual([balance, held], [entered('points', id), total(holding.filter((row) => row.payerId === id), (row) => row.cost)], where);
    assert.ok(held <= balance, where);
  }
  for (const { id, stock, reserved } of materials) {
    assert.deepEqual([stock, reserved], [entered('stock', id), total(holding, (row) => row.materials[id] ?? 0)], where);
    assert.ok(reserved <= stock, where);
  }
  for (const row of holding) {
    const { buffer, guarded } = all.find(({ id }) => id === row.machineId), gap = buffer * 60_000;
    assert.ok(!closures.some((shut) => shut.machineId === row.machineId && shut.start < row.end && row.start < shut.end), where);
    assert.ok(!holding.some((other) => other !== row && other.machineId === row.machineId && row.start < other.end + gap && other.start < row.end + gap), where);
    assert.ok(!guarded || certs.some((cert) => cert.memberId === row.memberId && cert.machineId === row.machineId && cert.until >= row.end), where);
  }
  for (const { payerId, memberId, limit } of allowances) assert.ok(total(holding.filter((row) => row.payerId === payerId && row.memberId === memberId), (row) => row.cost) <= limit, where);
}

for (const seed of [7, 2026]) {
  test(`[3.5, 3.6, 7.1, 8.8] after 250 mixed calls every version keeps the rules (sequence ${seed})`, async (t) => {
    const { hall, outcomes } = await randomHall(t, seed, 250), { versions, ledger } = await everything(hall);
    assert.ok(versions.length > 100 && outcomes.has('undo') && outcomes.has('redo') && outcomes.has('UNDO_CONFLICT') && outcomes.has('finish'), [...outcomes].join(' '));
    for (const version of versions) checkVersion(version, ledger);
  });
}

test('[10.9, 11.2, 11.8, 13.5] after 200 mixed calls a reopened hall, a replica and an import all agree', async (t) => {
  const { hall, dir, clock } = await randomHall(t, 99, 200), before = await everything(hall);
  const replica = await open(t, { replica: true }), fresh = await open(t, { clock: { now: () => 0 } });
  for (let after = 0, more = true; more; after += 50) {
    const page = await hall.changes({ after, limit: 50 });
    await replica.hall.apply(JSON.parse(JSON.stringify(page.changes)));
    more = page.more;
  }
  assert.deepEqual(await everything(replica.hall), before);
  await hall.close();
  assert.deepEqual(await everything((await open(t, { dir, clock })).hall), before);
  await fresh.hall.importData(before.exported, DESK);
  assert.deepEqual(business(await fresh.hall.state({ rev: 1 })), { ...business(before.versions.at(-1)), drafts: [] });
});

test('[8.2, 8.5] undoing everything one did in the reverse order leads back to the start', async (t) => {
  const { hall } = await seeded(t), start = business(await hall.state());
  await hall.addClosure({ machineId: 'laser', start: T0 + 9 * HOUR, end: T0 + 10 * HOUR }, ANN);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 200 }, ANN);
  await book(hall, 3, 1, { payerId: 'bob' }, ANN);
  await book(hall, 3, 1, { memberId: 'bob', wait: true }, ANN);
  await hall.move({ id: 'B1', start: T0 + 5 * HOUR, end: T0 + 6 * HOUR }, ANN);
  await hall.confirm({ id: 'B2' }, ANN);
  await hall.importCsv('machines', 'id,name,rate\nmill,Mill,4\nlaser,Laser 2,12\n', ANN);
  await hall.updateBooking({ id: 'B1', materials: { glue: 9 }, note: 'x' }, ANN);
  const end = business(await hall.state());
  for (let count = 0; count < 8; count += 1) await hall.undo(ANN);
  assert.deepEqual(business(await hall.state()), start);
  for (let count = 0; count < 8; count += 1) await hall.redo(ANN);
  assert.deepEqual(business(await hall.state()), end);
});

test('[6.2, 4.2, 5.3, 7.5, 8.6] a closed morning: queue, lapse, next in line, and an undo that comes too late', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.addMember({ id: 'cat', name: 'Cat' }, DESK);
  await hall.grant({ memberId: 'cat', points: 40 }, DESK);
  await book(hall, 4);
  await book(hall, 4, 1, { memberId: 'cat', wait: true });
  await hall.addClosure({ machineId: 'laser', start: T0 + 4 * HOUR, end: T0 + 5 * HOUR }, DESK);
  await hall.removeClosure({ id: 'C1' }, BOB);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['offered', 'waiting']);
  clock.time = T0 + 45 * 60_000;
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['expired', 'offered']);
  const { closedAt } = await bookingOf(hall, 'B1');
  assert.deepEqual([closedAt, (await bookingOf(hall, 'B2')).offerUntil], [T0 + HOUR / 2, T0 + HOUR]);
  await rejects(hall.undo(BOB), 'UNDO_CONFLICT');
  assert.deepEqual((await hall.notices({ memberId: 'ann' })).map(({ from, to }) => [from, to]), [[null, 'booked'], ['booked', 'waiting'], ['waiting', 'offered'], ['offered', 'expired']]);
  assert.deepEqual((await hall.notices({ memberId: 'cat' })).map(({ from, to }) => [from, to]), [[null, 'waiting'], ['waiting', 'offered']]);
});

test('[7.6, 4.1, 5.3, 2.8] a top-up overnight wins a slot at the price of its day', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.addMember({ id: 'cat', name: 'Cat', tier: 'pro' }, DESK);
  await hall.setRate({ machineId: 'laser', rate: 25, from: T0 + DAY }, DESK);
  await hall.addTopup({ memberId: 'cat', points: 40, everyDays: 1, from: T0 + 2 * HOUR, count: 5 }, DESK);
  await book(hall, 30, 1, { memberId: 'cat', wait: true });
  clock.time = T0 + 26 * HOUR;
  const { status, cost, offerUntil } = await bookingOf(hall, 'B1');
  assert.deepEqual([status, cost, offerUntil, (await memberOf(hall, 'cat')).held], ['offered', 80, T0 + 26.5 * HOUR, 80]);
});

test('[9.4, 10.9, 10.6] a client that repeats its calls after a restart books once', async (t) => {
  const { hall, dir, clock } = await seeded(t, { compactEvery: 2 });
  const calls = (target) => [
    target.book(slot(3), { ...ANN, requestId: 'a' }), target.batch([{ op: 'grant', input: { memberId: 'ann', points: 5 } }], { ...ANN, requestId: 'b' }), target.undo({ ...ANN, requestId: 'c' }),
  ];
  const first = await Promise.all(calls(hall));
  await hall.close();
  const again = await open(t, { dir, clock });
  assert.deepEqual(await Promise.all(calls(again.hall)), first);
  assert.deepEqual([(await again.hall.state()).rev, (await memberOf(again.hall, 'ann')).balance], [4, 1000]);
});

test('[9.10, 9.7, 6.2, 4.1] a draft made before a closure still applies, around what has changed', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await hall.saveDraft({ id: 'shift', steps: [{ op: 'updateBooking', input: { id: 'B1', note: 'moved' } }, { op: 'removeClosure', input: { id: 'C1' } }] }, BOB);
  await rejects(hall.applyDraft({ id: 'shift' }, BOB), 'NOT_FOUND', { index: 1 });
  await hall.addClosure({ machineId: 'laser', start: T0 + 3 * HOUR, end: T0 + 4 * HOUR }, ANN);
  const { results } = await hall.applyDraft({ id: 'shift' }, BOB);
  assert.deepEqual([results[0].booking.status, results[0].booking.note], ['offered', 'moved']);
  await hall.undo(BOB);
  await hall.undo(ANN);
  assert.deepEqual([(await bookingOf(hall, 'B1')).status, (await bookingOf(hall, 'B1')).cost, (await hall.state()).drafts.length], ['booked', 40, 1]);
});
