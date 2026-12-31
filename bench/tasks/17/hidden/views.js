import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ANN, BOB, book, bookingOf, cli, DAY, DESK, diskOf, everything, HOUR, open, rejects, seeded, slot, statusOf, T0, tempDir } from './fixture.js';

const wire = (value) => JSON.parse(JSON.stringify(value));

// Copies every change from one hall to another, `limit` at a time.
async function follow(source, replica, limit = 1000) {
  for (;;) {
    const { rev: after } = await replica.state();
    const { changes, more } = await source.changes({ after, limit });
    await replica.apply(wire(changes));
    if (!more) return;
  }
}

test('[13.1] changes come in pages', async (t) => {
  const { hall } = await seeded(t);
  for (const from of [3, 5]) await book(hall, from);
  const first = await hall.changes({ limit: 2 });
  assert.deepEqual([first.changes.map(({ rev }) => rev), first.rev, first.more], [[1, 2], 3, true]);
  const rest = await hall.changes({ after: 2 });
  assert.deepEqual([rest.changes.map(({ rev }) => rev), rest.rev, rest.more], [[3], 3, false]);
  assert.deepEqual(await hall.changes({ after: 3 }), { changes: [], rev: 3, more: false });
  await rejects(hall.changes({ limit: 1001 }), 'INVALID');
});

test('[13.3, 13.5, 11.2] a replica equals its source at every version, to the byte', async (t) => {
  const { hall, clock } = await seeded(t), replica = await open(t, { replica: true });
  await book(hall, 3, 1, { materials: { glue: 2 } }, { ...ANN, requestId: 'r' });
  await book(hall, 3, 1, { memberId: 'bob', wait: true }, BOB);
  await hall.cancel({ id: 'B1' }, ANN);
  await hall.undo(ANN);
  await hall.saveDraft({ id: 'd', steps: [{ op: 'grant', input: { memberId: 'ann', points: 1 } }] }, ANN);
  clock.time = T0 + DAY;
  await hall.state();
  await follow(hall, replica.hall, 2);
  assert.deepEqual(await everything(replica.hall), await everything(hall));
});

test('[13.2] a replica only watches: time changes nothing and writing is refused first of all', async (t) => {
  const { hall, clock } = await seeded(t), replica = await open(t, { replica: true, clock });
  await book(hall, 3);
  await follow(hall, replica.hall);
  clock.time = T0 + DAY;
  assert.deepEqual([(await replica.hall.state()).rev, await statusOf(replica.hall, 'B1')], [2, ['booked']]);
  for (const call of [replica.hall.grant({}, {}), replica.hall.undo(ANN), replica.hall.redo(ANN), replica.hall.batch([], ANN), replica.hall.importData('', ANN), replica.hall.saveDraft({}, ANN)]) {
    await rejects(call, 'READ_ONLY');
  }
  assert.deepEqual(await replica.hall.compact(), { rev: 2 });
  await follow(hall, replica.hall);
  assert.deepEqual(await statusOf(replica.hall, 'B1'), ['missed']);
});

test('[13.3, 13.4] known changes are skipped, gaps and differences refuse the whole lot', async (t) => {
  const { hall } = await seeded(t), replica = await open(t, { replica: true }), other = await seeded(t);
  for (const from of [3, 5]) await book(hall, from);
  await book(other.hall, 4);
  await book(other.hall, 6);
  const mine = wire((await hall.changes()).changes), theirs = wire((await other.hall.changes()).changes);
  assert.deepEqual(await replica.hall.apply(mine.slice(0, 2)), { applied: 2, skipped: 0, rev: 2 });
  await rejects(replica.hall.apply([{ ...mine[2], rev: 4 }]), 'GAP');
  await rejects(replica.hall.apply([theirs[1], mine[2]]), 'DIVERGED');
  assert.equal((await replica.hall.state()).rev, 2);
  assert.deepEqual(await replica.hall.apply(mine), { applied: 1, skipped: 2, rev: 3 });
  assert.deepEqual(await replica.hall.apply([]), { applied: 0, skipped: 0, rev: 3 });
  for (const bad of [{}, [1], [{ rev: 0 }], [mine[1], mine[0]], [mine[0], mine[2]]]) await rejects(replica.hall.apply(bad), 'INVALID');
  await rejects(hall.apply([]), 'NOT_REPLICA');
});

test('[13.6, 9.4, 8.2] a replica folder opened normally takes over: time, undo and requests go on', async (t) => {
  const { hall, clock } = await seeded(t), replica = await open(t, { replica: true, clock });
  await book(hall, 6, 1, {}, ANN);
  const first = await hall.cancel({ id: 'B1' }, { ...ANN, requestId: 'r' });
  await book(hall, 3, 1, {}, BOB);
  await follow(hall, replica.hall);
  await replica.hall.close();
  clock.time = T0 + 3.25 * HOUR;
  const heir = await open(t, { dir: replica.dir, clock });
  assert.deepEqual(await statusOf(heir.hall, 'B2'), ['missed']);
  assert.deepEqual(await heir.hall.cancel({ id: 'B1' }, { ...ANN, requestId: 'r' }), first);
  assert.equal((await heir.hall.undo(ANN)).target, 3);
  assert.deepEqual(await statusOf(heir.hall, 'B1'), ['booked']);
});

test('[14.2] the state can be had by version or by moment', async (t) => {
  const { hall, clock } = await seeded(t);
  clock.time = T0 + HOUR;
  await book(hall, 3);
  await book(hall, 5);
  const at = async (options) => (await hall.state(options)).rev;
  assert.deepEqual([await at({ rev: 0 }), await at({ rev: 2 }), await at({ at: T0 - 1 }), await at({ at: T0 }), await at({ at: T0 + HOUR - 1 }), await at({ at: T0 + HOUR })], [0, 2, 0, 1, 1, 3]);
  await rejects(hall.state({ rev: 4 }), 'NOT_FOUND');
  await rejects(hall.state({ rev: 1, at: T0 }), 'INVALID');
  clock.time = T0 + DAY;
  assert.equal(await at({ at: T0 + 3.25 * HOUR }), 4);
});

test('[14.3] history lists who did what, by page and by actor', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  await hall.updateBooking({ id: 'B1', note: 'n' }, BOB);
  await hall.undo(BOB);
  clock.time = T0 + DAY;
  const all = await hall.history();
  assert.deepEqual(all.map(({ rev, actor, op, target }) => [rev, actor, op, target]),
    [[1, 'desk', 'batch', null], [2, 'ann', 'book', null], [3, 'bob', 'updateBooking', null], [4, 'bob', 'undo', 3], [5, 'system', 'miss', null]]);
  assert.deepEqual(await hall.history({ actor: 'bob', limit: 1 }), [all[2]]);
  assert.deepEqual(await hall.history({ actor: 'system', after: 3 }), [all[4]]);
  assert.equal(all[4].at, T0 + 3.25 * HOUR);
});

test('[14.8] diff names what was added, removed and changed between any two versions', async (t) => {
  const { hall } = await seeded(t);
  await hall.batch([
    { op: 'book', input: slot(3) }, { op: 'removeMachine', input: { id: 'saw' } }, { op: 'updateMachine', input: { id: 'laser', rate: 11, name: 'L' } },
    { op: 'certify', input: { memberId: 'bob', machineId: 'laser', until: T0 + DAY } }, { op: 'setRate', input: { machineId: 'laser', rate: 1, from: T0 + DAY } },
  ], DESK);
  const expected = [
    ['members', 'ann', 'changed', ['held']], ['machines', 'laser', 'changed', ['name', 'rate']], ['machines', 'saw', 'removed', []],
    ['certs', 'bob:laser', 'added', []], ['rates', `laser:${T0 + DAY}`, 'added', []], ['bookings', 'B1', 'added', []],
  ].map(([table, id, change, fields]) => ({ table, id, change, fields }));
  assert.deepEqual(await hall.diff({ from: 1, to: 2 }), expected);
  const turned = { added: 'removed', removed: 'added', changed: 'changed' };
  assert.deepEqual(await hall.diff({ from: 2, to: 1 }), expected.map((row) => ({ ...row, change: turned[row.change] })));
  assert.deepEqual(await hall.diff({ from: 2, to: 2 }), []);
  await rejects(hall.diff({ from: 0, to: 3 }), 'NOT_FOUND');
});

test('[15.1, 15.2, 15.5] call passes JSON arguments and prints the answer as one line', async (t) => {
  const dir = tempDir(t), print = (value) => ({ code: 0, out: `${JSON.stringify(value)}\n`, err: '' });
  assert.deepEqual(await cli([dir, 'call', 'addMember', '{"id":"ann","name":"Ann"}', '{"actor":"desk"}']), print({ rev: 1, changed: true }));
  assert.deepEqual(await cli([dir, 'call', 'undo', '{"actor":"desk"}']), print({ rev: 2, changed: true, target: 1 }));
  assert.deepEqual(await cli([dir, 'call', 'importCsv', '"members"', '"id,name\\nbob,Bob\\n"', '{"actor":"desk"}']), print({ rev: 3, changed: true, added: 1, updated: 0, removed: 0, unchanged: 0 }));
  const { code, out } = await cli([dir, 'call', 'state']);
  assert.deepEqual([code, JSON.parse(out).rev, out.indexOf('\n')], [0, 3, out.length - 1]);
});

test('[15.5] errors go to stderr as one line with the code; wrong usage opens nothing', async (t) => {
  const dir = tempDir(t);
  for (const args of [[], [dir], [dir, 'show'], [dir, 'call'], [dir, 'call', 'close'], [dir, 'call', 'apply', '[]'], [dir, 'call', 'constructor'],
    [dir, 'call', 'state', '{'], [dir, 'call', 'state', '{}', '{}'],
    [dir, 'export'], [dir, 'csv', 'members'], [dir, 'import', 'file'], [dir, 'import', 'file', '--actor', 'a', '--now']]) {
    const { code, out, err } = await cli(args);
    assert.deepEqual([code, out], [2, ''], args.join(' '));
    assert.match(err, /^USAGE:[^\n]*\n$/);
  }
  assert.equal(fs.existsSync(dir), false);
  const { code, out, err } = await cli([dir, 'call', 'cancel', '{"id":"B1"}', '{"actor":"a"}']);
  assert.deepEqual([code, out], [1, '']);
  assert.match(err, /^NOT_FOUND:[^\n]*\n$/);
});

test('[15.3, 15.4] export, import and csv work on files', async (t) => {
  const { hall, dir } = await seeded(t), folder = path.dirname(dir), file = path.join(folder, 'hall.json'), other = path.join(folder, 'other');
  await book(hall, 3);
  const [text, table] = [await hall.exportData(), await hall.exportCsv('bookings')];
  await hall.close();
  fs.writeFileSync(file, 'old');
  assert.deepEqual(await cli([dir, 'export', file]), { code: 0, out: '{"rev":2}\n', err: '' });
  assert.deepEqual(await cli([dir, 'csv', 'bookings', path.join(folder, 'b.csv')]), { code: 0, out: '{"rev":2}\n', err: '' });
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(path.join(folder, 'b.csv'), 'utf8')], [text, table]);
  const counts = { rev: 1, changed: true, added: 6, updated: 0, removed: 0, unchanged: 0 };
  assert.deepEqual(JSON.parse((await cli([other, 'import', file, '--actor', 'desk', '--dry-run'])).out), counts);
  assert.deepEqual(JSON.parse((await cli([other, 'import', file, '--actor', 'desk'])).out), counts);
  assert.equal((await bookingOf((await open(t, { dir: other })).hall, 'B1')).status, 'booked');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['b.csv', 'data', 'hall.json', 'other']);
});

test('[15.3, 15.5] export keeps out of the data folder, and a failure leaves the old file', async (t) => {
  const { hall, dir } = await seeded(t);
  await hall.close();
  const before = diskOf(dir);
  for (const file of ['journal.log', 'snapshot.json', 'mine.json', path.join('..', 'data', 'journal.log')]) {
    const { code, err } = await cli([dir, 'export', path.join(dir, file)]);
    assert.deepEqual([code, err.split(':')[0]], [1, 'INVALID']);
  }
  assert.deepEqual(diskOf(dir), before);
  const kept = path.join(path.dirname(dir), 'kept.csv');
  fs.writeFileSync(kept, 'old');
  assert.match((await cli([dir, 'csv', 'colours', kept])).err, /^INVALID:/);
  assert.equal(fs.readFileSync(kept, 'utf8'), 'old');
  assert.match((await cli([dir, 'export', path.join(dir, '..', 'no', 'such', 'x.json')])).err, /^STORAGE:/);
  assert.match((await cli([dir, 'import', path.join(dir, '..', 'none.json'), '--actor', 'a'])).err, /^STORAGE:/);
});
