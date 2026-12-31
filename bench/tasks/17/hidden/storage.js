import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { crc32 } from '../src/crc32.js';
import {
  ANN, BOB, book, DAY, DESK, diskOf, everything, HOUR, memberOf, open, rejects, seeded, slot, statusOf, T0, tempDir, watchedIo, writeDisk,
} from './fixture.js';

const JOURNAL = 'journal.log', SNAPSHOT = 'snapshot.json';
const broken = () => Object.assign(new Error('the disk is full'), { code: 'ENOSPC' });

// File operations that do what `plan` says for the next matching call: 'none', 'half' or 'all' of the work, and then fail.
function faultyIo() {
  const plan = [];
  const io = watchedIo(async (name, args, run) => {
    if (plan[0]?.name !== name) return run();
    const { amount } = plan.shift();
    if (amount === 'all') await run();
    if (amount === 'half') fs.appendFileSync(args[0], args[1].subarray(0, args[1].length >> 1));
    throw broken();
  });
  return { io, fail: (name, amount = 'none') => plan.push({ name, amount }) };
}

// A hall with something of everything in it: undone and redone changes, a queue, a draft, a series and requests.
async function furnished(t, options) {
  const place = await seeded(t, options), { hall, clock } = place;
  await book(hall, 3, 1, { materials: { glue: 2 } }, { ...ANN, requestId: 'first' });
  await book(hall, 3, 1, { memberId: 'bob', wait: true }, BOB);
  await hall.bookSeries({ ...slot(6, 1, { memberId: 'bob' }), everyDays: 1, count: 2 }, BOB);
  await hall.saveDraft({ id: 'plan', steps: [{ op: 'grant', input: { memberId: 'ann', points: 1 } }] }, ANN);
  await hall.addTopup({ memberId: 'ann', points: 5, everyDays: 1, from: T0 + 2 * HOUR, count: 3 }, DESK);
  clock.time = T0 + 2 * HOUR;
  await hall.cancel({ id: 'B1' }, ANN);
  await hall.undo(ANN);
  return place;
}

async function sameAfterwards(hall) {
  const redone = await hall.redo(ANN);
  const repeated = await hall.book(slot(3, 1, { materials: { glue: 2 } }), { ...ANN, requestId: 'first' });
  const { booking } = await hall.book(slot(12), BOB);
  return { redone, repeated, booking, undone: await hall.undo(BOB), all: await everything(hall) };
}

test('[10.1, 10.2, 10.3] each change is on disk as one checked line before its call returns', async (t) => {
  const { hall, dir } = await seeded(t);
  await book(hall, 3, 1, { note: 'déjà vu ✓' });
  const text = fs.readFileSync(path.join(dir, JOURNAL), 'utf8'), lines = text.split('\n');
  assert.deepEqual([lines.length, lines.at(-1), fs.readdirSync(dir)], [3, '', [JOURNAL]]);
  lines.slice(0, 2).forEach((line, index) => {
    assert.equal(line.slice(0, 9), `${crc32(Buffer.from(line.slice(9)))} `);
    assert.equal(JSON.parse(line.slice(9)).rev, index + 1);
  });
});

test('[10.9] closing and opening again changes nothing that can be seen or done', async (t) => {
  const [kept, reopened] = [await furnished(t), await furnished(t)];
  const before = await everything(reopened.hall);
  await reopened.hall.close();
  const { hall } = await open(t, reopened);
  assert.deepEqual(await everything(hall), before);
  assert.deepEqual(await sameAfterwards(hall), await sameAfterwards(kept.hall));
});

test('[10.4, 10.5, 10.9] compacting gathers the files and loses no history, undo step or request', async (t) => {
  const [kept, compacted] = [await furnished(t), await furnished(t)];
  const { rev } = await compacted.hall.state();
  assert.deepEqual(await compacted.hall.compact(), { rev });
  const disk = diskOf(compacted.dir), [sum, body, rest] = disk[SNAPSHOT].split('\n');
  assert.deepEqual([Object.keys(disk), disk[JOURNAL], rest], [[JOURNAL, SNAPSHOT], '', '']);
  assert.equal(sum, crc32(Buffer.from(body, 'latin1')));
  await compacted.hall.close();
  const { hall } = await open(t, compacted);
  assert.deepEqual(await everything(hall), await everything(kept.hall));
  assert.deepEqual(await sameAfterwards(hall), await sameAfterwards(kept.hall));
});

test('[10.6] the folder compacts itself when the journal reaches the given number of changes', async (t) => {
  const { hall, dir } = await open(t, { compactEvery: 3 });
  const add = (id) => hall.addMember({ id, name: id }, DESK);
  await add('a');
  await add('b');
  assert.equal(diskOf(dir)[SNAPSHOT], undefined);
  await add('c');
  assert.deepEqual([diskOf(dir)[JOURNAL], diskOf(dir)[SNAPSHOT].length > 0], ['', true]);
  await add('d');
  assert.equal(diskOf(dir)[JOURNAL].split('\n').length, 2);
  await rejects(open(t, { compactEvery: 0 }), 'INVALID');
});

test('[10.6] a compaction that fails on its own does not fail the change that set it off', async (t) => {
  for (const step of ['write', 'rename', 'truncate']) {
    const { io, fail } = faultyIo(), { hall, dir } = await open(t, { compactEvery: 2, io });
    await hall.addMember({ id: 'a', name: 'a' }, DESK);
    fail(step, step === 'write' ? 'half' : 'none');
    assert.deepEqual(await hall.addMember({ id: 'b', name: 'b' }, DESK), { rev: 2, changed: true });
    await hall.addMember({ id: 'c', name: 'c' }, DESK);
    assert.equal(diskOf(dir)[JOURNAL], '', step);
    await hall.close();
    assert.equal((await (await open(t, { dir })).hall.state()).rev, 3);
  }
});

test('[10.3, 1.3] a failed append is STORAGE, leaves no trace in memory or on disk, and the hall goes on', async (t) => {
  for (const amount of ['none', 'half', 'all']) {
    const { io, fail } = faultyIo(), { hall, dir } = await seeded(t, { io });
    const before = await everything(hall), disk = diskOf(dir);
    fail('append', amount);
    await rejects(hall.book(slot(3), { ...ANN, requestId: 'r' }), 'STORAGE');
    assert.deepEqual([await everything(hall), diskOf(dir)], [before, disk], amount);
    assert.equal((await hall.grant({ memberId: 'ann', points: 1 }, { ...ANN, requestId: 'r' })).rev, 2);
    assert.equal((await book(hall, 3)).id, 'B1');
    const after = await everything(hall);
    await hall.close();
    assert.deepEqual(await everything((await open(t, { dir })).hall), after, amount);
  }
});

test('[10.3] when the file cannot be put right at once, that is done before anything is added', async (t) => {
  const { io, fail } = faultyIo(), { hall, dir } = await seeded(t, { io });
  fail('append', 'half');
  fail('truncate');
  fail('truncate');
  await rejects(hall.grant({ memberId: 'ann', points: 1 }, DESK), 'STORAGE');
  await rejects(hall.grant({ memberId: 'ann', points: 2 }, DESK), 'STORAGE');
  await hall.grant({ memberId: 'ann', points: 4 }, DESK);
  await hall.close();
  assert.equal((await memberOf((await open(t, { dir })).hall, 'ann')).balance, 1004);
});

test('[10.5] a compaction that fails at any step is STORAGE and harms nothing', async (t) => {
  for (const [step, amount] of [['write', 'none'], ['write', 'half'], ['rename', 'none'], ['truncate', 'none']]) {
    const { io, fail } = faultyIo(), { hall, dir } = await furnished(t, { io });
    fail(step, amount);
    await rejects(hall.compact(), 'STORAGE');
    await book(hall, 14, 1, { memberId: 'bob' });
    const before = await everything(hall);
    await hall.close();
    const again = await open(t, { dir, clock: { now: () => T0 + 2 * HOUR } });
    assert.deepEqual(await everything(again.hall), before, `${step} ${amount}`);
    await again.hall.compact();
  }
});

test('[10.5, 10.7] power lost at any moment of any write leaves the version before or after it', async (t) => {
  const images = [];
  let returned = 0, dir = null;
  const shoot = () => images.push({ disk: diskOf(dir), returned });
  const io = watchedIo(async (name, [file, bytes, ...rest], run) => {
    dir = path.dirname(file);
    shoot();
    if (name === 'append' || name === 'write') {
      for (const part of [1, bytes.length >> 1, bytes.length - 1]) {
        const { disk } = images.at(-1), done = bytes.subarray(0, part).toString('latin1');
        const key = path.basename(file), old = name === 'append' ? images.findLast((image) => image.whole)?.disk[key] ?? '' : '';
        images.push({ disk: { ...disk, [key]: old + done }, returned });
      }
    }
    await run(file, bytes, ...rest);
    shoot();
    images.at(-1).whole = true;
  });
  const { hall, clock } = await open(t, { io, compactEvery: 4 });
  const step = async (work) => {
    await work;
    returned = (await hall.state()).rev;
  };
  await step(hall.addMember({ id: 'ann', name: 'Ann' }, DESK));
  await step(hall.addMachine({ id: 'laser', name: 'Laser', rate: 10 }, DESK));
  await step(hall.addTopup({ memberId: 'ann', points: 500, everyDays: 1, from: T0 + HOUR, count: 2 }, DESK));
  await step(hall.book(slot(3, 1, { wait: true }), ANN));
  clock.time = T0 + HOUR;
  await step(hall.confirm({ id: 'B1' }, ANN));
  await step(hall.undo(ANN));
  await step(hall.compact());
  await step(hall.redo(ANN));
  clock.time = T0 + 2 * DAY;
  await step(hall.state());
  const { versions, history } = await everything(hall);
  assert.ok(images.length > 60);
  for (const [index, { disk, returned: safe }] of images.entries()) {
    const copy = tempDir(t);
    writeDisk(copy, disk);
    const { hall: found } = await open(t, { dir: copy, clock: { now: () => 0 } }), { rev, ...state } = await found.state();
    assert.ok(rev >= safe, `image ${index}: version ${rev} but ${safe} had been returned`);
    assert.deepEqual({ rev, ...state }, versions[rev], `image ${index}`);
    assert.deepEqual(await found.history(), history.slice(0, rev), `image ${index}`);
    await found.close();
  }
});

test('[10.8] an unfinished last line is dropped and cut off, wherever it was cut', async (t) => {
  const { hall, dir } = await seeded(t);
  const before = await hall.state(), whole = diskOf(dir)[JOURNAL];
  await book(hall, 3);
  await hall.close();
  const text = diskOf(dir)[JOURNAL];
  for (const length of [whole.length + 1, whole.length + 9, whole.length + 30, text.length - 1]) {
    writeDisk(dir, { [JOURNAL]: text.slice(0, length) });
    const again = await open(t, { dir });
    assert.deepEqual(await again.hall.state(), before);
    assert.equal(diskOf(dir)[JOURNAL], whole);
    assert.equal((await book(again.hall, 3)).id, 'B1');
    await again.hall.close();
    assert.equal((await (await open(t, { dir })).hall.state()).rev, 2);
  }
});

test('[10.8] damage anywhere else is CORRUPT and the files are left alone', async (t) => {
  const { hall, dir } = await seeded(t);
  await hall.compact();
  for (const from of [3, 4, 5]) await book(hall, from, 1, { memberId: 'bob' });
  await hall.close();
  const good = diskOf(dir), lines = good[JOURNAL].split('\n');
  const flipped = (text, at) => text.slice(0, at) + (text[at] === '0' ? '1' : '0') + text.slice(at + 1);
  const body = JSON.stringify({ rev: 9 }), checked = (text) => `${crc32(Buffer.from(text))} ${text}`;
  for (const damage of [
    { [JOURNAL]: flipped(good[JOURNAL], 20) }, { [JOURNAL]: flipped(good[JOURNAL], good[JOURNAL].length - 5) },
    { [JOURNAL]: [lines[0], lines[2], ''].join('\n') }, { [JOURNAL]: [lines[1], lines[2], ''].join('\n') }, { [JOURNAL]: `${good[JOURNAL]}\n` },
    { [JOURNAL]: `${good[JOURNAL]}${checked(body)}\n` }, { [JOURNAL]: `${good[JOURNAL]}${checked('{"rev":')}\n` },
    { [SNAPSHOT]: flipped(good[SNAPSHOT], 40) }, { [SNAPSHOT]: good[SNAPSHOT].slice(0, 200) },
  ]) {
    const disk = { ...good, ...damage };
    writeDisk(dir, disk);
    await rejects(open(t, { dir }), 'CORRUPT');
    assert.deepEqual(diskOf(dir), disk);
  }
  writeDisk(dir, good);
  assert.equal((await (await open(t, { dir })).hall.state()).rev, 4);
});

test('[5.2, 10.3] a look that cannot record what time brought is STORAGE, and works once the disk does', async (t) => {
  const { io, fail } = faultyIo(), { hall, clock } = await seeded(t, { io });
  await book(hall, 3);
  clock.time = T0 + DAY;
  fail('append', 'half');
  await rejects(hall.state(), 'STORAGE');
  assert.deepEqual([await statusOf(hall, 'B1'), (await hall.state()).rev], [['missed'], 3]);
});

test('[10.10] close waits for the calls already made, may be repeated, and ends everything else', async (t) => {
  const { hall, dir } = await seeded(t);
  const pending = Array.from({ length: 5 }, () => hall.grant({ memberId: 'ann', points: 1 }, DESK));
  await hall.close();
  assert.equal(diskOf(dir)[JOURNAL].split('\n').length, 7);
  assert.equal((await Promise.all(pending)).at(-1).rev, 6);
  await hall.close();
  await rejects(hall.state(), 'CLOSED');
  await rejects(hall.addMember({}, {}), 'CLOSED');
  await rejects(hall.compact(), 'CLOSED');
});

test('[1.1, 10.1, 10.7] a folder is made when missing, and a left-over snapshot.tmp is ignored', async (t) => {
  const dir = path.join(tempDir(t), 'deep', 'er');
  const { hall } = await open(t, { dir });
  await hall.addMember({ id: 'a', name: 'a' }, DESK);
  await hall.close();
  writeDisk(dir, { 'snapshot.tmp': 'half a snap' });
  const again = await open(t, { dir });
  assert.equal((await again.hall.state()).members.length, 1);
  await again.hall.compact();
  assert.deepEqual(Object.keys(diskOf(dir)), [JOURNAL, SNAPSHOT]);
  await rejects(open(t, { dir: 'relative/path' }), 'INVALID');
});
