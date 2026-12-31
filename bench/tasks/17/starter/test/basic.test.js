import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openHall, runCli } from '../src/index.js';

const HOUR = 3_600_000, NINE = Date.UTC(2026, 0, 5, 9), DESK = { actor: 'desk' };
const morning = (from, more = {}) => ({ memberId: 'ann', machineId: 'laser', start: NINE + from * HOUR, end: NINE + (from + 1) * HOUR, ...more });

async function openHere(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'makerhall-test-')), dir = path.join(root, 'data');
  const clock = { time: NINE, now: () => clock.time };
  const hall = await openHall({ dir, clock });
  t.after(async () => {
    await hall.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { hall, dir, clock };
}

async function withLaser(t) {
  const place = await openHere(t), { hall } = place;
  await hall.addMember({ id: 'ann', name: 'Ann' }, DESK);
  await hall.addMachine({ id: 'laser', name: 'Laser', rate: 10 }, DESK);
  await hall.grant({ memberId: 'ann', points: 100 }, DESK);
  return place;
}

const refused = (promise, code) => assert.rejects(promise, (error) => error.code === code);

test('a booking holds points and refuses a second one in its slot', async (t) => {
  const { hall } = await withLaser(t);
  const { rev, booking } = await hall.book(morning(3), DESK);
  assert.deepEqual([rev, booking.id, booking.status, booking.cost], [4, 'B1', 'booked', 40]);
  assert.equal((await hall.state()).members[0].held, 40);
  await refused(hall.book(morning(3), DESK), 'BUSY');
});

test('a waiting booking is offered the slot when it is freed', async (t) => {
  const { hall } = await withLaser(t);
  await hall.book(morning(3), DESK);
  await hall.book(morning(3, { wait: true }), DESK);
  await hall.cancel({ id: 'B1' }, DESK);
  assert.deepEqual((await hall.state()).bookings.map(({ status }) => status), ['cancelled', 'offered']);
});

test('a booking nobody turns up for is missed after a quarter of an hour', async (t) => {
  const { hall, clock } = await withLaser(t);
  await hall.book(morning(3), DESK);
  clock.time = NINE + 9 * HOUR;
  const { bookings: [booking], members: [ann] } = await hall.state();
  assert.deepEqual([booking.status, booking.closedAt, ann.balance], ['missed', NINE + 3.25 * HOUR, 80]);
});

test('undo and redo are new versions', async (t) => {
  const { hall } = await withLaser(t);
  assert.deepEqual(await hall.undo(DESK), { rev: 4, changed: true, target: 3 });
  assert.equal((await hall.state()).members[0].balance, 0);
  assert.deepEqual(await hall.redo(DESK), { rev: 5, changed: true, target: 3 });
  assert.equal((await hall.state()).members[0].balance, 100);
});

test('a batch is all or nothing', async (t) => {
  const { hall } = await withLaser(t);
  const steps = [{ op: 'book', input: morning(3) }, { op: 'grant', input: { memberId: 'ann', points: -70 } }];
  await assert.rejects(hall.batch(steps, DESK), (error) => error.code === 'POINTS' && error.index === 1);
  assert.deepEqual((await hall.state()).bookings, []);
});

test('a request id makes a repeated call harmless', async (t) => {
  const { hall } = await withLaser(t), opts = { ...DESK, requestId: 'r1' };
  assert.deepEqual(await hall.book(morning(3), opts), await hall.book(morning(3), opts));
  assert.equal((await hall.state()).bookings.length, 1);
});

test('reopening a folder brings everything back', async (t) => {
  const { hall, dir, clock } = await withLaser(t);
  await hall.book(morning(3), DESK);
  const before = await hall.state();
  await hall.close();
  const again = await openHall({ dir, clock });
  assert.deepEqual(await again.state(), before);
  await again.close();
});

test('an export can be imported into an empty folder', async (t) => {
  const { hall } = await withLaser(t), other = await openHere(t);
  await other.hall.importData(await hall.exportData(), DESK);
  assert.deepEqual((await other.hall.state()).members, (await hall.state()).members);
});

test('members go out as a table', async (t) => {
  const { hall } = await withLaser(t);
  assert.equal(await hall.exportCsv('members'), 'id,name,tier,balance,held\r\nann,Ann,basic,100,0\r\n');
});

test('the command line answers with one line of JSON', async (t) => {
  const { hall, dir, clock } = await withLaser(t);
  await hall.close();
  let out = '';
  const code = await runCli([dir, 'call', 'history', '{"limit":1}'], { stdout: { write: (text) => { out += text; } }, stderr: { write() {} }, clock });
  assert.deepEqual([code, JSON.parse(out)], [0, [{ rev: 1, at: NINE, actor: 'desk', op: 'addMember', target: null }]]);
});
