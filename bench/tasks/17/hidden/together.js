import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, book, bookingOf, business, DESK, HOUR, memberOf, open, rejects, seeded, slot, statusOf, T0 } from './fixture.js';

test('[9.1] calls made at once are done in the order they were made', async (t) => {
  const { hall } = await seeded(t);
  const results = await Promise.allSettled([
    hall.book(slot(3), ANN), hall.book(slot(3), BOB), hall.cancel({ id: 'B1' }, ANN), hall.book(slot(3), BOB), hall.state(), hall.undo(BOB),
  ]);
  assert.deepEqual(results.map(({ value, reason }) => reason?.code ?? value.rev), [2, 'BUSY', 3, 4, 4, 5]);
  assert.deepEqual(results[4].value.bookings.map(({ status }) => status), ['cancelled', 'booked']);
  assert.deepEqual(await statusOf(hall, 'B1', 'B2'), ['cancelled', null]);
});

test('[9.1] many changes sent together lose nothing', async (t) => {
  const { hall, dir, clock } = await seeded(t);
  await Promise.all(Array.from({ length: 60 }, (_, index) => hall.grant({ memberId: index % 2 ? 'ann' : 'bob', points: index + 1 }, DESK)));
  assert.deepEqual([(await memberOf(hall, 'ann')).balance, (await memberOf(hall, 'bob')).balance, (await hall.state()).rev], [1930, 1900, 61]);
  await hall.close();
  assert.equal((await (await open(t, { dir, clock })).hall.state()).rev, 61);
});

test('[9.2, 9.3] edits of different fields on the same version both stand, of the same field clash', async (t) => {
  const { hall } = await seeded(t);
  const { rev: base } = await hall.state();
  await hall.updateMachine({ id: 'saw', name: 'Table saw', buffer: 15 }, { ...ANN, base });
  await hall.updateMachine({ id: 'saw', rate: 9 }, { ...BOB, base });
  await rejects(hall.updateMachine({ id: 'saw', name: 'Band saw', guarded: true, buffer: 30 }, { ...BOB, base }), 'CONFLICT', { fields: ['buffer', 'name'] });
  assert.deepEqual((await hall.state()).machines[1], { id: 'saw', name: 'Table saw', rate: 9, buffer: 15, guarded: false });
});

test('[9.3] the same value, or a value that has come back, is no clash', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'Anne' }, ANN);
  assert.deepEqual(await hall.updateMember({ id: 'ann', name: 'Anne' }, { ...BOB, base: 1 }), { rev: 2, changed: false });
  await hall.updateMember({ id: 'ann', name: 'Ann' }, ANN);
  assert.equal((await hall.updateMember({ id: 'ann', name: 'Annie' }, { ...BOB, base: 1 })).changed, true);
  await rejects(hall.updateMember({ id: 'ann', name: 'X' }, { ...BOB, base: 5 }), 'INVALID');
});

test('[9.3] something that was not there at the base version clashes on every field that differs', async (t) => {
  const { hall } = await seeded(t);
  await hall.addMember({ id: 'cat', name: 'Cat' }, DESK);
  await rejects(hall.updateMember({ id: 'cat', name: 'Kat', tier: 'basic' }, { ...DESK, base: 1 }), 'CONFLICT', { fields: ['name'] });
});

test('[9.3, 3.12] booking edits merge by field, materials as one, and offers are not in the way', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true, materials: { glue: 1 } });
  const { rev: base } = await hall.state();
  await hall.cancel({ id: 'B1' }, ANN);
  await hall.updateBooking({ id: 'B2', note: 'n' }, { ...ANN, base });
  await hall.updateBooking({ id: 'B2', materials: { glue: 2 } }, { ...BOB, base });
  await rejects(hall.updateBooking({ id: 'B2', materials: { glue: 3 } }, { ...ANN, base }), 'CONFLICT', { fields: ['materials'] });
  const { status, note, materials } = await bookingOf(hall, 'B2');
  assert.deepEqual([status, note, materials], ['offered', 'n', { glue: 2 }]);
});

test('[9.4] a repeated request gives the first answer and does nothing more, even after undo', async (t) => {
  const { hall, clock } = await seeded(t);
  const opts = { ...ANN, requestId: 'r-1' };
  const first = await hall.book(slot(3, 1, { note: 'a' }), opts);
  await hall.updateBooking({ id: 'B1', note: 'b' }, BOB);
  await hall.undo(BOB);
  await hall.undo(ANN);
  const { rev } = await hall.state();
  assert.deepEqual(await hall.book({ note: 'a', ...slot(3) }, opts), first);
  clock.time = T0 + 5 * HOUR;
  assert.deepEqual(await hall.book(slot(3, 1, { note: 'a' }), opts), first);
  assert.deepEqual([(await hall.state()).rev, (await hall.state()).bookings], [rev, []]);
});

test('[9.4] the same request id for anything else is refused before other errors', async (t) => {
  const { hall } = await seeded(t);
  await hall.grant({ memberId: 'ann', points: 5 }, { ...DESK, requestId: 'r' });
  await rejects(hall.grant({ memberId: 'nobody', points: 6 }, { ...DESK, requestId: 'r' }), 'REQUEST_REUSED');
  await rejects(hall.grant({ memberId: 'ann', points: 5 }, { ...ANN, requestId: 'r' }), 'REQUEST_REUSED');
  await rejects(hall.undo({ ...DESK, requestId: 'r' }), 'REQUEST_REUSED');
  assert.equal((await memberOf(hall, 'ann')).balance, 1005);
});

test('[9.5] failed and empty calls do not use up a request id', async (t) => {
  const { hall } = await seeded(t);
  const opts = { ...DESK, requestId: 'r' };
  await rejects(hall.transfer({ fromId: 'ann', toId: 'bob', points: 5000 }, opts), 'POINTS');
  await hall.updateMember({ id: 'ann', name: 'Ann' }, opts);
  await hall.batch([{ op: 'grant', input: { memberId: 'ann', points: 9 } }], { ...opts, dryRun: true });
  assert.equal((await hall.grant({ memberId: 'ann', points: 1 }, opts)).changed, true);
});

test('[9.4, 8.2] undo with a request id happens once', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'ann', name: 'A' }, ANN);
  await hall.updateMember({ id: 'ann', tier: 'pro' }, ANN);
  const once = { ...ANN, requestId: 'u' };
  assert.deepEqual(await hall.undo(once), await hall.undo(once));
  assert.equal((await memberOf(hall, 'ann')).name, 'A');
});

test('[9.6, 9.7] a batch is one version whose steps see each other', async (t) => {
  const { hall } = await seeded(t);
  const { rev, changed, results } = await hall.batch([
    { op: 'addMember', input: { id: 'cat', name: 'Cat' } }, { op: 'grant', input: { memberId: 'cat', points: 40 } },
    { op: 'book', input: slot(3, 1, { memberId: 'cat' }) }, { op: 'updateBooking', input: { id: 'B1', note: 'later' } },
  ], DESK);
  assert.deepEqual([rev, changed, results.length, results[0], results[2].booking.note], [2, true, 4, {}, 'later']);
  assert.equal((await memberOf(hall, 'cat')).held, 40);
});

test('[9.6, 1.3] one failing step undoes the whole batch and says which it was', async (t) => {
  const { hall } = await seeded(t);
  const before = await hall.state();
  await rejects(hall.batch([{ op: 'book', input: slot(3) }, { op: 'grant', input: { memberId: 'ann', points: -961 } }], DESK), 'POINTS', { index: 1 });
  await rejects(hall.batch([{ op: 'book', input: slot(3) }, { op: 'book', input: { id: 1 } }], DESK), 'INVALID', { index: 1 });
  for (const steps of [[], {}, [{ op: 'undo', input: {} }], [{ op: 'batch', input: [] }], [{ op: 'toString', input: {} }], Array(101).fill({ op: 'grant', input: {} })]) {
    await rejects(hall.batch(steps, DESK), 'INVALID', { index: undefined });
  }
  assert.deepEqual(await hall.state(), before);
  assert.equal((await book(hall, 3)).id, 'B1');
});

test('[9.7] base covers a batch\'s updates and is measured before the batch began', async (t) => {
  const { hall } = await seeded(t);
  await hall.updateMember({ id: 'bob', name: 'Bobby' }, BOB);
  await hall.batch([
    { op: 'updateMember', input: { id: 'ann', name: 'A' } }, { op: 'updateMember', input: { id: 'ann', name: 'AA' } },
    { op: 'updateMember', input: { id: 'bob', tier: 'basic' } },
  ], { ...ANN, base: 1 });
  assert.equal((await memberOf(hall, 'ann')).name, 'AA');
  await rejects(hall.batch([{ op: 'grant', input: { memberId: 'ann', points: 1 } }, { op: 'updateMember', input: { id: 'bob', name: 'R' } }], { ...ANN, base: 1 }),
    'CONFLICT', { index: 1, fields: ['name'] });
});

test('[9.8] a dry run answers exactly as the real call and leaves nothing', async (t) => {
  const { hall } = await seeded(t);
  await book(hall, 3);
  await book(hall, 3, 1, { memberId: 'bob', wait: true });
  const steps = [{ op: 'cancel', input: { id: 'B1' } }, { op: 'book', input: slot(5) }], before = await hall.state();
  const dry = await hall.batch(steps, { ...ANN, dryRun: true });
  await rejects(hall.batch([...steps, steps[0]], { ...ANN, dryRun: true }), 'STATE', { index: 2 });
  assert.deepEqual(await hall.state(), before);
  assert.deepEqual(await hall.batch(steps, ANN), dry);
  await rejects(hall.redo(ANN), 'NOTHING');
});

test('[9.9, 9.10] a draft is kept until it is carried out, and undo brings it back', async (t) => {
  const { hall } = await seeded(t);
  const steps = [{ op: 'updateMember', input: { id: 'ann', name: 'A' } }, { op: 'book', input: slot(3) }];
  assert.deepEqual(await hall.saveDraft({ id: 'plan', steps }, ANN), { rev: 2, changed: true });
  assert.deepEqual((await hall.state()).drafts, [{ id: 'plan', base: 2, steps }]);
  const before = business(await hall.state());
  const { rev, results } = await hall.applyDraft({ id: 'plan' }, BOB);
  assert.deepEqual([rev, results.length, results[1].booking.id, (await hall.state()).drafts], [3, 2, 'B1', []]);
  await hall.undo(BOB);
  assert.deepEqual(business(await hall.state()), before);
  await hall.dropDraft({ id: 'plan' }, BOB);
  await rejects(hall.applyDraft({ id: 'plan' }, BOB), 'NOT_FOUND');
});

test('[9.10, 9.3] a draft made obsolete by others is refused and kept', async (t) => {
  const { hall } = await seeded(t);
  const steps = [{ op: 'grant', input: { memberId: 'ann', points: 1 } }, { op: 'updateMember', input: { id: 'ann', name: 'A', tier: 'pro' } }];
  await hall.saveDraft({ id: 'plan', steps }, ANN);
  await hall.updateMember({ id: 'ann', name: 'Zoe' }, BOB);
  await rejects(hall.applyDraft({ id: 'plan' }, ANN), 'CONFLICT', { index: 1, fields: ['name'] });
  await hall.saveDraft({ id: 'plan', steps }, ANN);
  assert.equal((await hall.state()).drafts[0].base, 4);
  await hall.applyDraft({ id: 'plan' }, ANN);
  assert.deepEqual([(await memberOf(hall, 'ann')).name, (await memberOf(hall, 'ann')).balance], ['A', 1001]);
});

test('[9.9] a draft takes the same steps as a batch, whose input is looked at only when it is carried out', async (t) => {
  const { hall } = await seeded(t);
  await hall.saveDraft({ id: 'odd', steps: [{ op: 'grant', input: { memberId: 'ann' } }] }, ANN);
  await rejects(hall.applyDraft({ id: 'odd' }, ANN), 'INVALID', { index: 0 });
  for (const op of ['saveDraft', 'applyDraft', 'dropDraft', 'redo', 'importData']) await rejects(hall.saveDraft({ id: 'x', steps: [{ op, input: { id: 'odd' } }] }, ANN), 'INVALID');
  await rejects(hall.batch([{ op: 'dropDraft', input: { id: 'odd' } }], ANN), 'INVALID');
  await rejects(hall.saveDraft({ id: 'x', steps: [] }, ANN), 'INVALID');
});
