import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, book, business, cli, DAY, DESK, everything, HOUR, open, rejects, seeded, slot, SLOT, statusOf, T0 } from './fixture.js';

const wire = (value) => JSON.parse(JSON.stringify(value));
const parsed = async (hall) => JSON.parse(await hall.exportData());
const named = (...list) => ({ problems: list.map((path) => ({ path })) });

test('[11.2] the same data reached another way is the same text', async (t) => {
  const texts = [];
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const { hall } = await open(t);
    await hall.batch(order.flatMap((id) => [{ op: 'addMaterial', input: { id, name: id } }, { op: 'restock', input: { materialId: id, qty: 9 } }]), DESK);
    const laser = order[0] === 'a' ? { id: 'laser', name: 'L', rate: 0 } : { rate: 0, name: 'L', id: 'laser' };
    await hall.batch([{ op: 'addMachine', input: laser }, { op: 'addMember', input: { id: 'ann', name: 'A' } }], DESK);
    await book(hall, 3, 1, { materials: Object.fromEntries(order.map((id) => [id, 1])) });
    texts.push(await hall.exportData());
  }
  assert.equal(texts[0], texts[1]);
});

test('[11.3, 7.5, 8.10] bookings that an import takes, brings or alters are reported and can be undone', async (t) => {
  const { hall } = await seeded(t), other = await seeded(t);
  await book(hall, 3);
  await book(hall, 5, 1, { memberId: 'bob' });
  const before = business(await hall.state());
  await book(other.hall, 3);
  await other.hall.cancel({ id: 'B1' }, DESK);
  await other.hall.undo(DESK);
  await book(other.hall, 8, 1, { memberId: 'bob' });
  await other.hall.cancel({ id: 'B1' }, DESK);
  await book(other.hall, 9);
  const root = await parsed(other.hall);
  root.bookings.splice(1, 1);
  const { added, updated, removed } = await hall.importData(JSON.stringify(root), ANN);
  assert.deepEqual([added, updated, removed], [1, 1, 1]);
  assert.deepEqual((await hall.notices({ after: 2 })).map(({ memberId, bookingId, from, to }) => [memberId, bookingId, from, to]), [['bob', 'B2', 'booked', null]]);
  await hall.undo(ANN);
  assert.deepEqual(business(await hall.state()), before);
  assert.equal((await book(hall, 12)).id, 'B4');
});

test('[11.6] an object is judged with the ones before it that are in order', async (t) => {
  const { hall } = await seeded(t);
  await hall.grant({ memberId: 'ann', points: -920 }, DESK);
  await book(hall, 3, 1, { materials: { glue: 15 } });
  await book(hall, 5);
  const root = await parsed(hall);
  const refused = (change, ...list) => {
    const copy = structuredClone(root);
    change(copy);
    return rejects(hall.importData(JSON.stringify(copy), DESK), 'IMPORT', named(...list));
  };
  const third = { ...root.bookings[0], id: 'B9', start: T0 + 3.5 * HOUR, end: T0 + 5 * HOUR };
  await refused((copy) => { copy.nextBooking = 10; copy.bookings.push(third); }, 'bookings[2]');
  await refused((copy) => { copy.nextBooking = 10; copy.bookings.unshift(third); }, 'bookings[1]');
  await refused((copy) => { copy.bookings.push({ ...root.bookings[0] }); }, 'bookings[2]');
  await refused((copy) => { copy.bookings[0].memberId = 'zed'; copy.members[0].balance = 39; }, 'members[0]', 'bookings[0]');
  await refused((copy) => { copy.bookings[0].memberId = 'zed'; copy.members[0].balance = 40; copy.materials[0].stock = 0; }, 'bookings[0]');
  await refused((copy) => { copy.machines[0].rate = -1; copy.bookings[1].start = T0 + 3 * HOUR; }, 'machines[0]');
});

test('[11.6, 2.5] finished bookings need their members, machines and materials as well', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 1 } });
  await hall.cancel({ id: 'B1' }, DESK);
  const root = await parsed(hall);
  for (const list of ['members', 'machines', 'materials']) await rejects(hall.importData(JSON.stringify({ ...root, [list]: [] }), DESK), 'IMPORT', named('bookings[0]'));
});

test('[11.7, 11.3] an import does not ask about the quota, but offers afterwards do', async (t) => {
  const { hall } = await seeded(t), root = await parsed(hall);
  const made = async (id, from, more) => ({ ...(await hall.batch([{ op: 'book', input: slot(from) }], { ...DESK, dryRun: true })).results[0].booking, id, ...more });
  root.bookings = [await made('B1', 3), await made('B2', 4), await made('B3', 5), await made('B4', 6, { status: 'waiting', cost: 0 }),
    await made('B5', 7, { status: 'waiting', cost: 0, memberId: 'bob', payerId: 'bob' })];
  root.nextBooking = 6;
  await hall.importData(JSON.stringify(root), DESK);
  assert.deepEqual(await statusOf(hall, 'B3', 'B4', 'B5'), ['booked', 'waiting', 'offered']);
});

test('[11.8] every version of a varied hall survives export and import', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.updateMachine({ id: 'saw', guarded: true, buffer: 45 }, DESK);
  await hall.certify({ memberId: 'bob', machineId: 'saw', until: T0 + 9 * DAY }, DESK);
  await hall.bookSeries({ ...slot(2, 2, { memberId: 'bob', machineId: 'saw', materials: { glue: 3 } }), everyDays: 2, count: 3 }, BOB);
  await book(hall, 2);
  await book(hall, 2, 1, { memberId: 'bob', wait: true, note: '"\n,' });
  await hall.addTopup({ memberId: 'bob', points: 5, everyDays: 1, from: T0 + HOUR, count: 2 }, DESK);
  await hall.addClosure({ machineId: 'laser', start: T0 + 2 * HOUR, end: T0 + 2 * HOUR + SLOT }, DESK);
  await hall.undo(DESK);
  await hall.cancel({ id: 'B4' }, ANN);
  clock.time = T0 + 2 * HOUR;
  await hall.checkIn({ id: 'B1' }, BOB);
  clock.time = T0 + 5 * DAY;
  const { rev } = await hall.state();
  for (let at = 1; at <= rev; at += 1) {
    const other = await open(t), text = await hall.exportData({ rev: at });
    await other.hall.importData(text, DESK);
    assert.equal(await other.hall.exportData(), text.replace(/"rev": \d+,\n {2}"at": \d+/, `"rev": 1,\n  "at": ${T0}`), `version ${at}`);
  }
});

test('[12.7, 12.6] a repeated id is wrong even when its first row was wrong itself', async (t) => {
  const { hall } = await seeded(t);
  await rejects(hall.importCsv('members', 'id,name\ncat,\ncat,Cat\ncat,Cat\n', DESK), 'IMPORT', { problems: [{ line: 2 }, { line: 3 }, { line: 4 }] });
});

test('[12.4, 12.5] a table changes only what it names, and an empty cell is an empty text', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'saw', buffer: 30, guarded: true }, DESK);
  await hall.importCsv('machines', 'rate,id\n8,saw\n', ANN);
  assert.deepEqual((await hall.state()).machines.map(({ id, rate, buffer }) => [id, rate, buffer]), [['laser', 10, 0], ['saw', 8, 30]]);
  await rejects(hall.importCsv('machines', 'id,rate\nsaw,\n', ANN), 'IMPORT', { problems: [{ line: 2 }] });
  await rejects(hall.importCsv('members', 'id,tier\nann,\n', ANN), 'IMPORT', { problems: [{ line: 2 }] });
  assert.deepEqual((await hall.history({ after: 2 })).map(({ op }) => op), ['importCsv']);
});

test('[12.2, 12.9] awkward names go out and come back', async (t) => {
  const { hall } = await seeded(t), other = await open(t), names = ['a,b', '"', '""x""', 'a "b" c', "it's", 'é✓😀', '=1+1', 'a;b:c'];
  for (const [index, name] of names.entries()) await hall.addMaterial({ id: `m${index}`, name }, DESK);
  await other.hall.importCsv('materials', await hall.exportCsv('materials'), DESK);
  assert.deepEqual((await other.hall.state()).materials, (await hall.state()).materials);
});

test('[13.1, 13.5] a replica can itself be the source of another', async (t) => {
  const { hall } = await seeded(t), middle = await open(t, { replica: true }), last = await open(t, { replica: true });
  await book(hall, 3, 1, {}, ANN);
  await hall.undo(ANN);
  await middle.hall.apply(wire((await hall.changes()).changes));
  await middle.hall.compact();
  await last.hall.apply(wire((await middle.hall.changes()).changes));
  assert.deepEqual(await everything(last.hall), await everything(hall));
});

test('[13.6, 13.4] a folder that went its own way no longer follows', async (t) => {
  const { hall, clock } = await seeded(t), copy = await open(t, { replica: true });
  await copy.hall.apply(wire((await hall.changes()).changes));
  await copy.hall.close();
  const own = await open(t, { dir: copy.dir, clock });
  await book(own.hall, 3);
  await own.hall.close();
  await book(hall, 4);
  await book(hall, 6);
  const back = await open(t, { dir: copy.dir, replica: true });
  await rejects(back.hall.apply(wire((await hall.changes({ after: 1 })).changes)), 'DIVERGED');
  assert.deepEqual([(await back.hall.state()).rev, (await back.hall.state()).bookings[0].start], [2, T0 + 3 * HOUR]);
});

test('[13.3, 10.3] a batch of changes that cannot be written is not taken in at all', async (t) => {
  const { hall } = await seeded(t), { defaultIo } = await import('../src/io.js');
  await book(hall, 3);
  let isFull = true;
  const io = { ...defaultIo, append: (file, bytes) => (isFull ? defaultIo.append(file, bytes.subarray(0, -3)).then(() => { throw new Error('full'); }) : defaultIo.append(file, bytes)) };
  const copy = await open(t, { replica: true, io }), changes = wire((await hall.changes()).changes);
  await rejects(copy.hall.apply(changes), 'STORAGE');
  assert.equal((await copy.hall.state()).rev, 0);
  isFull = false;
  assert.deepEqual(await copy.hall.apply(changes), { applied: 2, skipped: 0, rev: 2 });
});

test('[14.8, 6.2] diff shows what a closure did to bookings and members', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await hall.saveDraft({ id: 'd', steps: [{ op: 'cancel', input: { id: 'B1' } }] }, DESK);
  await hall.addClosure({ machineId: 'laser', start: T0 + 3 * HOUR, end: T0 + 4 * HOUR }, DESK);
  assert.deepEqual((await hall.diff({ from: 2, to: 4 })).map(({ table, id, change, fields }) => [table, id, change, ...fields]),
    [['members', 'ann', 'changed', 'held'], ['closures', 'C1', 'added'], ['bookings', 'B1', 'changed', 'cost', 'status'], ['drafts', 'd', 'added']]);
});

test('[15.2, 5.2] the command line settles time before it answers', async (t) => {
  const { hall, dir, clock } = await seeded(t);
  await book(hall, 3);
  await hall.close();
  clock.time = T0 + DAY;
  const { out } = await cli([dir, 'call', 'history', '{"after":2}'], clock);
  assert.deepEqual(JSON.parse(out).map(({ op }) => op), ['miss']);
  const { code, err } = await cli([dir, 'call', 'batch', '[{"op":"cancel","input":{"id":"B1"}}]', '{"actor":"ann"}'], clock);
  assert.deepEqual([code, err.startsWith('STATE:')], [1, true]);
});
