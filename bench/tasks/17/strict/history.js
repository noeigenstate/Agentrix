import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  ANN, BOB, book, bookingOf, business, DAY, DESK, diskOf, everything, HOUR, makeClock, memberOf, open, rejects, seeded, slot, SLOT, statusOf, T0, tempDir, watchedIo, writeDisk,
} from './fixture.js';

const people = ['ann', 'bob', 'cat'];

function dice(seed) {
  let value = seed;
  return (below) => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return Math.floor((value / 2 ** 32) * below);
  };
}

// The calls of a random day, worked out from what the hall shows, so two halls that agree get the same ones.
async function randomCall(hall, clock, roll) {
  const { bookings, topups, closures } = await hall.state(), unfinished = bookings.filter(({ closedAt }) => closedAt === null);
  const person = people[roll(3)], start = clock.time - (clock.time % SLOT) + (1 + roll(40)) * SLOT, target = unfinished[roll(unfinished.length)];
  const span = { machineId: ['laser', 'saw'][roll(2)], start, end: start + (1 + roll(6)) * SLOT };
  const calls = [
    ['book', { memberId: person, ...span, wait: true, materials: { glue: 1 + roll(5) } }], ['book', { memberId: person, payerId: people[roll(3)], ...span, wait: true }],
    ['bookSeries', { memberId: person, ...span, everyDays: 1, count: 2, onBusy: ['skip', 'wait'][roll(2)] }], ['grant', { memberId: person, points: roll(90) - 40 }],
    ['updateMachine', { id: span.machineId, rate: roll(30), guarded: roll(4) === 0 }], ['addClosure', span], ['certify', { memberId: person, machineId: span.machineId, until: start + DAY }],
    ['allowPayer', { payerId: person, memberId: people[roll(3)], limit: 1 + roll(200) }], ['setRate', { machineId: span.machineId, rate: roll(30), from: start }],
    ['addTopup', { memberId: person, points: 1 + roll(9), everyDays: 1, from: start, count: 1 + roll(3) }], ['restock', { materialId: 'glue', qty: 1 + roll(4) }],
    ...(target ? [['cancel', { id: target.id }], ['confirm', { id: target.id }], ['move', { id: target.id, ...span }], ['updateBooking', { id: target.id, materials: { glue: 1 + roll(4) } }]] : []),
    ...(topups.length ? [['stopTopup', { id: topups[0].id }]] : []), ...(closures.length ? [['removeClosure', { id: closures[0].id }]] : []),
  ];
  return calls[roll(calls.length)];
}

const attempt = (promise) => promise.then((value) => ({ value }), (error) => {
  assert.match(error.code ?? error.stack, /^[A-Z_]+$/);
  return { code: error.code };
});

async function withCat(t, options) {
  const place = await seeded(t, options);
  await place.hall.batch([{ op: 'addMember', input: { id: 'cat', name: 'Cat', tier: 'pro' } }, { op: 'grant', input: { memberId: 'cat', points: 90 } }], DESK);
  return place;
}

for (const seed of [11, 12, 13]) {
  test(`[8.5, 8.10, 1.3] undo straight after any change restores the state before it, redo the one after (sequence ${seed})`, async (t) => {
    const { hall, clock } = await withCat(t), roll = dice(seed), done = new Set();
    for (let index = 0; index < 90; index += 1) {
      clock.time += roll(4) * 7 * 60_000;
      const [op, input] = await randomCall(hall, clock, roll), before = await hall.state();
      const { value, code } = await attempt(hall[op](input, ANN)), after = await hall.state();
      if (code || !value.changed) {
        assert.deepEqual(after, before, `${op} ${code}`);
        continue;
      }
      done.add(op);
      await hall.undo(ANN);
      assert.deepEqual(business(await hall.state()), business(before), `undo ${op}`);
      await hall.redo(ANN);
      assert.deepEqual(business(await hall.state()), business(after), `redo ${op}`);
    }
    assert.ok(done.size >= 10, [...done].join(' '));
  });
}

test('[10.6, 10.9, 9.1] a hall that is compacted and reopened all the time matches one that never is', async (t) => {
  const calm = await withCat(t), busy = await withCat(t, { compactEvery: 1 });
  const rolls = [dice(5), dice(5)];
  let restless = busy.hall;
  for (let index = 0; index < 120; index += 1) {
    calm.clock.time += (index % 4) * 11 * 60_000;
    busy.clock.time = calm.clock.time;
    if (index % 7 === 0) {
      await restless.close();
      restless = (await open(t, { dir: busy.dir, clock: busy.clock, compactEvery: 1 + (index % 3) })).hall;
    }
    const opts = { actor: people[index % 3], requestId: `r${index}` };
    const turns = await Promise.all([calm.hall, restless].map(async (hall, which) => {
      if (index % 5 === 4) return attempt(hall[index % 2 ? 'undo' : 'redo'](opts));
      const [op, input] = await randomCall(hall, calm.clock, rolls[which]);
      return attempt(hall[op](input, opts));
    }));
    assert.deepEqual(turns[1], turns[0], `call ${index}`);
  }
  assert.deepEqual(await everything(restless), await everything(calm.hall));
});

test('[8.3, 8.6] a blocked change does not stand in the way of an earlier one that is named', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'A' }, ANN);
  await hall.updateMachine({ id: 'saw', name: 'S', rate: 8 }, ANN);
  await hall.updateMachine({ id: 'saw', rate: 9 }, BOB);
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
  assert.deepEqual([(await hall.state()).machines[1].name, (await hall.state()).rev], ['S', 4]);
  assert.equal((await hall.undo({ ...ANN, rev: 2 })).target, 2);
  await hall.undo(BOB);
  assert.equal((await hall.undo(ANN)).target, 3);
  assert.deepEqual([(await hall.redo(ANN)).target, (await hall.redo(ANN)).target], [3, 2]);
});

test('[8.4, 9.4] a repeated request does not clear what can be redone', async (t) => {
  const { hall } = await seeded(t), opts = { ...ANN, requestId: 'r' };
  await hall.grant({ memberId: 'ann', points: 5 }, opts);
  await hall.updateMember({ id: 'ann', name: 'A' }, ANN);
  await hall.undo(ANN);
  await hall.grant({ memberId: 'ann', points: 5 }, opts);
  assert.equal((await hall.redo(ANN)).target, 3);
});

test('[8.7, 8.8] a transfer is undone only while the receiver still has the points free', async (t) => {
  const { hall } = await seeded(t);
  await hall.transfer({ fromId: 'ann', toId: 'bob', points: 100 }, ANN);
  await hall.grant({ memberId: 'bob', points: -1068 }, DESK);
  await book(hall, 3, 1, { memberId: 'bob' });
  await rejects(hall.undo(ANN), 'UNDO_CONFLICT');
  await hall.grant({ memberId: 'bob', points: 100 }, DESK);
  await hall.undo(ANN);
  assert.deepEqual([(await memberOf(hall, 'ann')).balance, (await memberOf(hall, 'bob')).balance], [1000, 32]);
});

test('[8.8, 3.6] undo of a buffer, a certificate or a limit that bookings now rely on is refused', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMachine({ id: 'laser', buffer: 30, guarded: true }, DESK);
  await hall.updateMachine({ id: 'laser', buffer: 0 }, ANN);
  await hall.certify({ memberId: 'ann', machineId: 'laser', until: T0 + DAY }, BOB);
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 40 }, { actor: 'cat' });
  await hall.allowPayer({ payerId: 'bob', memberId: 'ann', limit: 80 }, { actor: 'cat' });
  await book(hall, 3, 1, { payerId: 'bob' });
  await book(hall, 4, 1, { payerId: 'bob' });
  const before = await hall.state();
  for (const actor of ['ann', 'bob', 'cat']) await rejects(hall.undo({ actor }), 'UNDO_CONFLICT');
  assert.deepEqual(await hall.state(), before);
  await hall.cancel({ id: 'B2' }, DESK);
  await hall.undo(ANN);
  await hall.undo({ actor: 'cat' });
});

test('[3.7, 8.8] undo does not ask about the quota', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await hall.cancel({ id: 'B1' }, ANN);
  await book(hall, 4);
  await book(hall, 5);
  await hall.undo(ANN);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2', 'B3'), ['booked', 'booked', 'booked']);
});

test('[8.9] redo brings nothing back after its time either', async (t) => {
  const { hall, clock } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  await hall.undo(ANN);
  clock.time = T0 + 3.25 * HOUR - 1;
  assert.equal((await hall.redo(ANN)).target, 2);
  await hall.undo(ANN);
  clock.time += 1;
  await rejects(hall.redo(ANN), 'UNDO_TOO_LATE');
});

test('[9.3, 5.3] what time changed counts as a change since the base version', async (t) => {
  const { hall, clock } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'A' }, ANN);
  await book(hall, 3);
  clock.time = T0 + DAY;
  assert.equal((await hall.updateBooking({ id: 'B1', note: 'late' }, { ...DESK, base: 3 })).rev, 5);
  assert.deepEqual([(await bookingOf(hall, 'B1')).note, (await bookingOf(hall, 'B1')).status], ['late', 'missed']);
  await rejects(hall.updateMember({ id: 'ann', name: 'B' }, { ...DESK, base: 0 }), 'CONFLICT', { fields: ['name'] });
});

test('[9.4, 9.10, 9.8] a draft carried out under a request id is carried out once; a dry run ignores the id', async (t) => {
  const { hall } = await seeded(t), opts = { ...ANN, requestId: 'r' }, steps = [{ op: 'grant', input: { memberId: 'ann', points: 5 } }];
  await hall.saveDraft({ id: 'd', steps }, ANN);
  const first = await hall.applyDraft({ id: 'd' }, opts);
  assert.deepEqual(await hall.applyDraft({ id: 'd' }, opts), first);
  assert.equal((await hall.batch(steps, { ...opts, dryRun: true })).rev, 4);
  await rejects(hall.batch(steps, opts), 'REQUEST_REUSED');
  assert.equal((await memberOf(hall, 'ann')).balance, 1005);
});

test('[10.7, 9.4] after power is lost, repeating the call that was under way does it exactly once', async (t) => {
  const images = [];
  const io = watchedIo(async (name, args, run) => {
    const before = diskOf(path.dirname(args[0]));
    images.push(before);
    if (name === 'append') images.push({ ...before, 'journal.log': (before['journal.log'] ?? '') + args[1].subarray(0, args[1].length - 1).toString('latin1') });
    await run();
    images.push(diskOf(path.dirname(args[0])));
  });
  const { hall } = await seeded(t, { io, compactEvery: 2 });
  images.length = 0;
  const call = (target) => target.batch([{ op: 'grant', input: { memberId: 'ann', points: 5 } }, { op: 'book', input: slot(3) }], { ...ANN, requestId: 'once' });
  const first = await call(hall);
  assert.ok(images.length >= 9);
  for (const disk of images) {
    const dir = tempDir(t);
    writeDisk(dir, disk);
    const again = await open(t, { dir });
    assert.deepEqual(await call(again.hall), first);
    assert.deepEqual([(await again.hall.state()).rev, (await memberOf(again.hall, 'ann')).balance, (await again.hall.state()).bookings.length], [2, 1005, 1]);
    await again.hall.close();
  }
});

test('[10.1] every write goes through io, with absolute paths and Buffers, and only to the three files', async (t) => {
  const calls = [];
  const io = watchedIo((name, args, run) => {
    calls.push([name, ...args]);
    return run();
  });
  const { hall } = await seeded(t, { io });
  const appended = calls.filter(([name]) => name === 'append');
  assert.ok(appended.length > 0 && appended.every(([, file]) => path.basename(file) === 'journal.log'));
  const before = calls.length;
  await hall.compact();
  assert.deepEqual(calls.slice(before).map(([name, ...args]) => [name, ...args.filter((arg) => typeof arg === 'string').map((file) => path.basename(file))]),
    [['write', 'snapshot.tmp'], ['rename', 'snapshot.tmp', 'snapshot.json'], ['truncate', 'journal.log']]);
  for (const [name, file, bytes] of calls) assert.ok(path.isAbsolute(file) && (Buffer.isBuffer(bytes) || !['append', 'write'].includes(name)));
  const dead = await open(t, { io: watchedIo(() => Promise.reject(new Error('no disk'))) });
  await rejects(dead.hall.addMember({ id: 'a', name: 'A' }, DESK), 'STORAGE');
  await rejects(dead.hall.compact(), 'STORAGE');
  assert.deepEqual(diskOf(dead.dir), {});
});

test('[10.8, 10.4] a tail cut inside a character is dropped after a compaction too', async (t) => {
  const { hall, dir } = await seeded(t);
  await hall.compact();
  const before = diskOf(dir), state = await hall.state();
  await hall.updateMember({ id: 'ann', name: 'Zoë' }, DESK);
  await hall.close();
  const text = diskOf(dir)['journal.log'], cut = text.indexOf('\u00c3') + 1;
  assert.ok(cut > 0);
  writeDisk(dir, { 'journal.log': text.slice(0, cut) });
  assert.deepEqual(await (await open(t, { dir })).hall.state(), state);
  assert.deepEqual(diskOf(dir), before);
});

test('[10.9, 3.10] numbers used by undone bookings stay used after a restart', async (t) => {
  const { hall, dir } = await seeded(t);
  await book(hall, 3, 1, {}, ANN);
  await hall.undo(ANN);
  await hall.close();
  const again = await open(t, { dir });
  assert.equal((await book(again.hall, 3)).id, 'B2');
});

test('[5.4, 10.9] time does not go back over a restart', async (t) => {
  const { hall, dir, clock } = await seeded(t);
  clock.time = T0 + DAY;
  await hall.grant({ memberId: 'ann', points: 1 }, DESK);
  await hall.close();
  const again = await open(t, { dir, clock: makeClock(T0) });
  await rejects(again.hall.book(slot(23), DESK), 'TOO_LATE');
  assert.equal((await book(again.hall, 25)).createdAt, T0 + DAY);
});
