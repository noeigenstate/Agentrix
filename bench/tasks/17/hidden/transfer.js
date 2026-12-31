import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, book, bookingOf, business, byId, DAY, DESK, HOUR, memberOf, open, rejects, seeded, slot, SLOT, statusOf, T0 } from './fixture.js';

// A hall with every kind of object and every status in it.
async function mixed(t) {
  const place = await seeded(t), { hall, clock } = place;
  await hall.batch([
    { op: 'updateMachine', input: { id: 'saw', guarded: true, buffer: 15 } }, { op: 'certify', input: { memberId: 'bob', machineId: 'saw', until: T0 + 9 * DAY } },
    { op: 'setRate', input: { machineId: 'saw', rate: 11, from: T0 + DAY } }, { op: 'allowPayer', input: { payerId: 'ann', memberId: 'bob', limit: 500 } },
    { op: 'addTopup', input: { memberId: 'ann', points: 5, everyDays: 1, from: T0 + HOUR, count: 5 } },
    { op: 'addMember', input: { id: 'cat', name: 'Cat "the" Smith, Jr' } },
  ], DESK);
  await book(hall, 1, 1, { materials: { glue: 1 } });
  await book(hall, 2, 1);
  await book(hall, 2, 1, { memberId: 'bob', wait: true });
  await hall.bookSeries({ ...slot(3, 1, { memberId: 'bob', machineId: 'saw', payerId: 'ann', materials: { glue: 2 }, note: 'a, "b"\nc' }), everyDays: 1, count: 2 }, BOB);
  clock.time = T0 + HOUR;
  await hall.checkIn({ id: 'B1' }, DESK);
  clock.time = T0 + 1.5 * HOUR;
  await hall.finish({ id: 'B1' }, DESK);
  await hall.cancel({ id: 'B2' }, DESK);
  await book(hall, 5, 1);
  await book(hall, 5, 1, { memberId: 'cat', wait: true });
  await hall.addClosure({ machineId: 'laser', start: T0 + 20 * HOUR, end: T0 + 21 * HOUR, reason: 'clean' }, DESK);
  return place;
}

const parsed = async (hall, options) => JSON.parse(await hall.exportData(options));
const edited = (root, change) => {
  const copy = structuredClone(root);
  change(copy);
  return JSON.stringify(copy);
};
const paths = (...list) => ({ problems: list.map((path) => ({ path })) });
const lines = (...list) => ({ problems: list.map((line) => ({ line })) });

test('[11.1, 14.1] the export is the state without held, reserved and drafts, with the next numbers', async (t) => {
  const { hall } = await mixed(t);
  await hall.saveDraft({ id: 'd', steps: [{ op: 'grant', input: {} }] }, DESK);
  const { drafts, rev, at, members, materials, ...rest } = await hall.state();
  assert.deepEqual(await parsed(hall), {
    format: 'makerhall', version: 1, rev, at, nextBooking: 8, nextClosure: 2, nextSeries: 2, nextTopup: 2,
    members: members.map(({ held, ...row }) => row), materials: materials.map(({ reserved, ...row }) => row), ...rest,
  });
  assert.equal(drafts.length, 1);
});

test('[11.8, 11.3] an export read into an empty folder gives the same hall', async (t) => {
  const { hall, clock } = await mixed(t), other = await open(t, { clock });
  const text = await hall.exportData();
  const counts = await other.hall.importData(text, DESK);
  assert.deepEqual(counts, { rev: 1, changed: true, added: 18, updated: 0, removed: 0, unchanged: 0 });
  assert.deepEqual(business(await other.hall.state()), business(await hall.state()));
  assert.deepEqual(business(await parsed(other.hall)), business(JSON.parse(text)));
  assert.equal((await book(other.hall, 9)).id, (await book(hall, 9)).id);
});

test('[11.1, 11.8, 14.2] any earlier version can be exported and read in', async (t) => {
  const { hall, clock } = await mixed(t), { rev } = await hall.state();
  for (let at = 0; at <= rev; at += 1) {
    const other = await open(t, { clock }), root = await parsed(hall, { rev: at });
    await other.hall.importData(JSON.stringify(root), DESK);
    assert.deepEqual(business(await parsed(other.hall, { rev: (await other.hall.history({ limit: 1 })).length })), business(root), `version ${at}`);
  }
  await rejects(hall.exportData({ rev: rev + 1 }), 'NOT_FOUND');
});

test('[11.3, 1.9] reading in what is already there makes no version', async (t) => {
  const { hall } = await mixed(t), { rev } = await hall.state();
  assert.deepEqual(await hall.importData(await hall.exportData(), DESK), { rev, changed: false, added: 0, updated: 0, removed: 0, unchanged: 18 });
  const more = edited(await parsed(hall), (root) => { root.nextBooking = 50; });
  assert.equal((await hall.importData(more, DESK)).changed, true);
  assert.equal((await book(hall, 9)).id, 'B50');
});

test('[11.3, 11.4] an import adds, changes and removes, and books the differences in order', async (t) => {
  const { hall } = await seeded(t);
  await hall.batch([{ op: 'addMember', input: { id: 'zed', name: 'Z' } }, { op: 'grant', input: { memberId: 'zed', points: 9 } }], DESK);
  const text = edited(await parsed(hall), (root) => {
    root.members = [{ id: 'cat', name: 'Cat', tier: 'basic', balance: 7 }, { id: 'ann', name: 'Ann', tier: 'basic', balance: 990 }, root.members[1]];
    root.materials[0].stock = 25;
    root.machines[0].rate = 11;
  });
  const { rev, added, updated, removed, unchanged } = await hall.importData(text, DESK);
  assert.deepEqual([rev, added, updated, removed, unchanged], [3, 1, 3, 1, 2]);
  assert.deepEqual((await hall.ledger({ after: 4 })).map(({ account, ownerId, kind, amount }) => [account, ownerId, kind, amount]),
    [['points', 'ann', 'import', -10], ['points', 'cat', 'import', 7], ['points', 'zed', 'import', -9], ['stock', 'glue', 'import', 5]]);
});

test('[11.3, 8.6, 8.10] an import is undone in one step, keeping what was changed elsewhere since', async (t) => {
  const { hall } = await mixed(t);
  const before = business(await hall.state()), other = await seeded(t);
  await other.hall.updateMember({ id: 'ann', name: 'Other' }, DESK);
  await hall.importData(await other.hall.exportData(), ANN);
  assert.deepEqual((await hall.state()).bookings, []);
  await hall.updateMachine({ id: 'laser', name: 'Big laser' }, BOB);
  await hall.undo(ANN);
  before.machines[0].name = 'Big laser';
  assert.deepEqual(business(await hall.state()), before);
  assert.equal((await book(hall, 9)).id, 'B8');
});

test('[11.3, 9.10] drafts stay out of imports', async (t) => {
  const { hall } = await seeded(t), other = await open(t);
  await hall.saveDraft({ id: 'd', steps: [{ op: 'grant', input: { memberId: 'cat', points: 3 } }] }, DESK);
  await other.hall.addMember({ id: 'cat', name: 'Cat' }, DESK);
  await hall.importData(await other.hall.exportData(), DESK);
  assert.equal((await hall.state()).drafts.length, 1);
  await hall.applyDraft({ id: 'd' }, DESK);
  assert.equal((await memberOf(hall, 'cat')).balance, 3);
});

test('[11.7, 5.4, 4.1] overdue things may be read in and are settled by the next call at the local time', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await hall.addTopup({ memberId: 'bob', points: 5, everyDays: 1, from: T0 + 3 * HOUR, count: 3 }, DESK);
  const text = await hall.exportData(), later = { now: () => T0 + 2 * DAY }, other = await open(t, { clock: later });
  await other.hall.importData(text, DESK);
  assert.deepEqual((await other.hall.state({ rev: 1 })).bookings[0].status, 'booked');
  assert.deepEqual((await other.hall.history({ after: 1 })).map(({ op, at }) => [op, at - T0]), [['topup', 2 * DAY], ['miss', 2 * DAY], ['topup', 2 * DAY]]);
  assert.equal((await bookingOf(other.hall, 'B1')).closedAt, T0 + 2 * DAY);
  assert.equal(clock.time, T0);
});

test('[11.5] a file that is not an export has one problem at its root', async (t) => {
  const { hall } = await mixed(t), root = await parsed(hall);
  for (const text of [
    '', '{', '[]', 'null', edited(root, (copy) => { copy.version = 2; }), edited(root, (copy) => { copy.extra = 1; }), edited(root, (copy) => { delete copy.rates; }),
    edited(root, (copy) => { copy.members = {}; }), edited(root, (copy) => { copy.nextBooking = 7; }), edited(root, (copy) => { copy.nextSeries = 1; }),
    edited(root, (copy) => { copy.nextTopup = 1; }), edited(root, (copy) => { copy.rev = -1; }),
  ]) await rejects(hall.importData(text, DESK), 'IMPORT', paths(''));
  await rejects(hall.importData(root, DESK), 'INVALID');
});

test('[11.6] wrong objects are all named, once each, in the order of the lists', async (t) => {
  const { hall } = await mixed(t), before = await hall.state();
  const text = edited(await parsed(hall), (root) => {
    root.bookings[4].start += 1;
    root.bookings[0].charged = null;
    root.members[2].balance = -1;
    root.members[2].tier = 'gold';
    root.machines.push({ ...root.machines[0] });
    root.certs[0].memberId = 'nobody';
    root.closures[0].extra = true;
    root.topups[0].left = 0;
  });
  await rejects(hall.importData(text, DESK), 'IMPORT', paths('members[2]', 'machines[2]', 'certs[0]', 'topups[0]', 'closures[0]', 'bookings[0]', 'bookings[3]', 'bookings[4]'));
  assert.deepEqual(await hall.state(), before);
});

test('[11.6, 3.3] the fields of a booking have to fit its status', async (t) => {
  const { hall } = await mixed(t), root = await parsed(hall);
  const at = (id) => root.bookings.findIndex((row) => row.id === id);
  assert.deepEqual(await statusOf(hall, 'B1', 'B3', 'B4', 'B7'), ['done', 'offered', 'booked', 'waiting']);
  for (const [id, change] of [
    ['B7', { cost: 5 }], ['B7', { offerUntil: T0 }], ['B3', { offerUntil: null }], ['B3', { offerUntil: T0 + 2 * HOUR + 1 }], ['B4', { closedAt: T0 }],
    ['B4', { charged: 0 }], ['B1', { charged: 41 }], ['B1', { closedAt: null }], ['B1', { status: 'expired' }], ['B4', { materials: { glue: 0 } }], ['B4', { seriesId: 4 }],
  ]) await rejects(hall.importData(edited(root, (copy) => Object.assign(copy.bookings[at(id)], change)), DESK), 'IMPORT', paths(`bookings[${at(id)}]`));
});

test('[11.6] bookings that collide, lack leave or fall in a closure are named, the later of two', async (t) => {
  const { hall } = await mixed(t), root = await parsed(hall);
  const at = (id) => root.bookings.findIndex((row) => row.id === id), shift = (row, hours) => Object.assign(row, { start: T0 + hours * HOUR, end: T0 + (hours + 1) * HOUR });
  const refused = (change, ...list) => rejects(hall.importData(edited(root, change), DESK), 'IMPORT', paths(...list));
  await refused((copy) => { shift(copy.bookings[at('B5')], 4); }, `bookings[${at('B5')}]`);
  await refused((copy) => { copy.certs = []; }, `bookings[${at('B4')}]`, `bookings[${at('B5')}]`);
  await refused((copy) => { copy.allowances = []; }, `bookings[${at('B4')}]`, `bookings[${at('B5')}]`);
  await refused((copy) => { shift(copy.bookings[at('B6')], 20); }, `bookings[${at('B6')}]`);
});

test('[11.6] balances, stock and limits must cover the bookings that are in order', async (t) => {
  const { hall } = await mixed(t), root = await parsed(hall), held = byId((await hall.state()).members, 'ann').held;
  assert.deepEqual([held, root.allowances[0].limit], [23 + 36 + 40, 500]);
  const edit = (balance, stock, limit, cost) => edited(root, (copy) => {
    copy.members[0].balance = balance;
    copy.materials[0].stock = stock;
    copy.allowances[0].limit = limit;
    if (cost) copy.bookings.find((row) => row.id === 'B6').cost = cost;
  });
  await rejects(hall.importData(edit(held - 1, 3, 58), DESK), 'IMPORT', paths('members[0]', 'materials[0]', 'allowances[0]'));
  await rejects(hall.importData(edit(held - 1, 4, 59, -1), DESK), 'IMPORT', paths('bookings[5]'));
  assert.equal((await hall.importData(edit(held, 4, 59), DESK)).updated, 3);
});

test('[9.8, 11.3] a dry import tells what the real one then does', async (t) => {
  const { hall } = await seeded(t), other = await mixed(t), text = await other.hall.exportData(), before = await hall.state();
  const dry = await hall.importData(text, { ...DESK, dryRun: true });
  assert.deepEqual(await hall.state(), before);
  await rejects(hall.importData('{', { ...DESK, dryRun: true }), 'IMPORT');
  assert.deepEqual(await hall.importData(text, DESK), dry);
});

test('[12.1, 12.2] tables have the stated columns, quoting, times and line ends', async (t) => {
  const { hall } = await mixed(t);
  assert.equal(await hall.exportCsv('members'), 'id,name,tier,balance,held\r\nann,Ann,basic,965,99\r\nbob,Bob,pro,1000,32\r\ncat,"Cat ""the"" Smith, Jr",basic,0,0\r\n');
  assert.equal(await hall.exportCsv('machines'), 'id,name,rate,buffer,guarded\r\nlaser,Laser,10,0,false\r\nsaw,Saw,7,15,true\r\n');
  assert.equal(await hall.exportCsv('materials'), 'id,name,stock,reserved\r\nglue,Glue,19,4\r\n');
  const rows = (await hall.exportCsv('bookings')).split('\r\n');
  assert.equal(rows[0], 'id,seriesId,memberId,payerId,machineId,start,end,materials,note,status,cost,charged,offerUntil,createdAt,closedAt');
  assert.equal(rows[1], 'B1,,ann,ann,laser,2026-01-05T10:00:00.000Z,2026-01-05T11:00:00.000Z,glue:1,,done,40,20,,2026-01-05T09:00:00.000Z,2026-01-05T10:30:00.000Z');
  assert.equal(rows[4], 'B4,S1,bob,ann,saw,2026-01-05T12:00:00.000Z,2026-01-05T13:00:00.000Z,glue:2,"a, ""b""\nc",booked,23,,,2026-01-05T09:00:00.000Z,');
  assert.match(await hall.exportCsv('ledger'), /^seq,rev,at,account,ownerId,kind,amount,bookingId\r\n1,1,2026-01-05T09:00:00.000Z,points,ann,grant,1000,\r\n/);
  await rejects(hall.exportCsv('drafts'), 'INVALID');
});

test('[12.1, 14.2] a table can be had as it was at a version', async (t) => {
  const { hall } = await seeded(t);
  const before = [await hall.exportCsv('members'), await hall.exportCsv('ledger')];
  await hall.grant({ memberId: 'ann', points: 5 }, DESK);
  assert.deepEqual([await hall.exportCsv('members', { rev: 1 }), await hall.exportCsv('ledger', { rev: 1 })], before);
  assert.equal(await hall.exportCsv('members', { rev: 0 }), 'id,name,tier,balance,held\r\n');
});

test('[12.9, 12.4] exported tables read back to the same objects, and change nothing at home', async (t) => {
  const { hall } = await mixed(t), other = await open(t);
  for (const kind of ['members', 'machines', 'materials']) {
    const text = await hall.exportCsv(kind);
    assert.equal((await hall.importCsv(kind, text, DESK)).changed, false);
    await other.hall.importCsv(kind, text, DESK);
  }
  const pick = ({ members, machines, materials }) => [members.map((row) => ({ ...row, held: 0 })), machines, materials.map((row) => ({ ...row, reserved: 0 }))];
  assert.deepEqual(pick(await other.hall.state()), pick(await hall.state()));
});

test('[12.3, 12.4, 12.8] a table may leave columns out, reorder them and mix line ends', async (t) => {
  const { hall } = await seeded(t);
  const text = '\uFEFFbalance,name,id\r\n1005,Ann,ann\n\n7,"Cat, Dr ""C""",cat\r\n1000,Bob,bob';
  assert.deepEqual(await hall.importCsv('members', text, DESK), { rev: 2, changed: true, added: 1, updated: 1, removed: 0, unchanged: 1 });
  assert.deepEqual((await hall.state()).members.map(({ name, tier, balance }) => [name, tier, balance]), [['Ann', 'basic', 1005], ['Bob', 'pro', 1000], ['Cat, Dr "C"', 'basic', 7]]);
  assert.deepEqual((await hall.ledger({ after: 3 })).map(({ ownerId, kind, amount }) => [ownerId, kind, amount]), [['ann', 'import', 5], ['cat', 'import', 7]]);
  assert.equal((await hall.importCsv('machines', 'id\nsaw\n', DESK)).unchanged, 1);
});

test('[12.4, 12.9] held and reserved are ignored whatever they say', async (t) => {
  const { hall } = await seeded(t);
  assert.equal((await hall.importCsv('members', 'id,held\nann,lots\n', DESK)).changed, false);
  assert.equal((await hall.importCsv('materials', 'id,stock,reserved\nglue,21,-4\n', DESK)).updated, 1);
});

test('[12.6, 12.5] every wrong row is named by the line it begins on', async (t) => {
  const { hall } = await seeded(t), before = await hall.state();
  const text = [
    'id,name,rate,buffer,guarded', 'm1,"two', 'lines",1,0,false', 'm2,Ok,1,0,false', 'm3,Mill,1,0', '', 'm4,Mill,+1,0,false', 'm5,Mill,01,0,false',
    'm6,Mill,1,0,yes', 'm2,Twice,1,0,false', 'm7,Mi"ll,1,0,false', 'm8,"Mill"x,1,0,false', 'saw,Saw,,0,false', 'm9,Mill,1,7,false', 'laser,"Open,1,0,false', '',
  ].join('\n');
  await rejects(hall.importCsv('machines', text, DESK), 'IMPORT', lines(2, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15));
  assert.deepEqual(await hall.state(), before);
});

test('[12.3, 12.6] a first line that does not name the columns is the only problem told', async (t) => {
  const { hall } = await seeded(t);
  for (const text of ['', 'name\nx,y\n', 'id,colour\na,b\n', 'id,name,id\na,b,c\n', 'id,"name\n', 'id,buffer\n,,,\n']) await rejects(hall.importCsv('members', text, DESK), 'IMPORT', lines(1));
  await rejects(hall.importCsv('bookings', await hall.exportCsv('bookings'), DESK), 'INVALID');
});

test('[12.6] new rows need their columns, and no row may go below what bookings hold', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3, 1, { materials: { glue: 5 } });
  await rejects(hall.importCsv('machines', 'id,name\nsaw,Saw 2\nmill,Mill\n', DESK), 'IMPORT', lines(3));
  await rejects(hall.importCsv('members', 'id,balance\nann,39\nbob,0\ncat,5\n', DESK), 'IMPORT', lines(2, 4));
  await rejects(hall.importCsv('materials', 'id,stock\nglue,4\n', DESK), 'IMPORT', lines(2));
  assert.equal((await hall.importCsv('members', 'id,balance\nann,40\nbob,0\n', DESK)).updated, 2);
});

test('[12.6, 12.8, 2.4, 6.2] machine rows obey the same rules as updateMachine', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3);
  await book(hall, 4.25);
  await rejects(hall.importCsv('machines', 'id,buffer\nlaser,30\n', DESK), 'IMPORT', lines(2));
  await hall.importCsv('machines', 'id,guarded\nlaser,true\n', DESK);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['waiting', 'waiting']);
  await hall.undo(DESK);
  clock.time = T0 + 3 * HOUR - SLOT;
  await hall.checkIn({ id: 'B1' }, ANN);
  await rejects(hall.importCsv('machines', 'id,guarded\nsaw,true\nlaser,true\n', DESK), 'IMPORT', lines(3));
});

test('[12.8, 4.1, 9.8] a table that brings points makes offers, once, and its dry run says the same', async (t) => {
  const { hall } = await open(t);
  await hall.batch([{ op: 'addMember', input: { id: 'ann', name: 'Ann' } }, { op: 'addMachine', input: { id: 'laser', name: 'L', rate: 10 } }], DESK);
  await book(hall, 3, 1, { wait: true });
  const text = 'id,balance\nann,40\n', dry = await hall.importCsv('members', text, { ...DESK, dryRun: true });
  assert.deepEqual(await statusOf(hall, 'B1'), ['waiting']);
  assert.deepEqual(await hall.importCsv('members', text, { ...DESK, requestId: 'csv' }), dry);
  assert.deepEqual(await hall.importCsv('members', text, { ...DESK, requestId: 'csv' }), dry);
  assert.deepEqual([await statusOf(hall, 'B1'), (await hall.state()).rev], [['offered'], 3]);
});
