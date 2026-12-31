// Shared set-up: temporary folders, a clock the test moves, a small hall, and file operations that can fail or be cut short.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openHall, runCli } from '../src/index.js';
import { defaultIo } from '../src/io.js';

export const MIN = 60_000;
export const SLOT = 15 * MIN;
export const HOUR = 4 * SLOT;
export const DAY = 24 * HOUR;
export const T0 = Date.UTC(2026, 0, 5, 9);
export const ANN = { actor: 'ann' };
export const BOB = { actor: 'bob' };
export const DESK = { actor: 'desk' };

export function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'makerhall-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return path.join(root, 'data');
}

export function makeClock(time = T0) {
  const clock = { time, now: () => clock.time };
  return clock;
}

// Opens a folder; the hall is closed when the test ends.
export async function open(t, { hall: closed, dir = tempDir(t), clock = makeClock(), ...options } = {}) {
  const hall = await openHall({ ...options, dir, clock });
  t.after(() => hall.close().catch(() => {}));
  return { hall, dir, clock };
}

// Members ann (basic) and bob (pro) with 1000 points each, a laser at 10 a slot, a saw at 7 and 20 glue.
export async function seeded(t, options = {}) {
  const place = await open(t, options), { hall } = place;
  await hall.batch([
    { op: 'addMember', input: { id: 'ann', name: 'Ann' } },
    { op: 'addMember', input: { id: 'bob', name: 'Bob', tier: 'pro' } },
    { op: 'addMachine', input: { id: 'laser', name: 'Laser', rate: 10 } },
    { op: 'addMachine', input: { id: 'saw', name: 'Saw', rate: 7 } },
    { op: 'addMaterial', input: { id: 'glue', name: 'Glue' } },
    { op: 'grant', input: { memberId: 'ann', points: 1000 } },
    { op: 'grant', input: { memberId: 'bob', points: 1000 } },
    { op: 'restock', input: { materialId: 'glue', qty: 20 } },
  ], DESK);
  return place;
}

// A slot on the laser for ann, `from` and `hours` in hours after the start of the test.
export const slot = (from, hours = 1, more = {}) =>
  ({ memberId: 'ann', machineId: 'laser', start: T0 + from * HOUR, end: T0 + (from + hours) * HOUR, ...more });

export async function book(hall, from, hours, more, opts = DESK) {
  return (await hall.book(slot(from, hours, more), opts)).booking;
}

export async function rejects(promise, code, more = {}) {
  const error = await promise.then((value) => assert.fail(`expected ${code}, got ${JSON.stringify(value)}`), (reason) => reason);
  assert.equal(error.code, code, error.stack);
  for (const [name, value] of Object.entries(more)) assert.deepEqual(error[name], value, name);
  return error;
}

export const byId = (list, id) => list.find((row) => row.id === id);
export const bookingOf = async (hall, id) => byId((await hall.state()).bookings, id);
export const statusOf = async (hall, ...ids) => {
  const { bookings } = await hall.state();
  return ids.map((id) => byId(bookings, id)?.status ?? null);
};
export const memberOf = async (hall, id) => byId((await hall.state()).members, id);

// Everything a caller can read, to compare two halls or two moments.
export async function everything(hall) {
  const { rev } = await hall.state();
  const versions = [];
  for (let at = 0; at <= rev; at += 1) versions.push(await hall.state({ rev: at }));
  return {
    versions, exported: await hall.exportData(), history: await hall.history({ limit: 1000 }), ledger: await hall.ledger(), notices: await hall.notices(),
  };
}

export const business = (state) => ({ ...state, rev: 0, at: 0 });

// The default file operations, each passing through `intercept(name, args, run)`.
export function watchedIo(intercept) {
  return Object.fromEntries(Object.entries(defaultIo).map(([name, run]) => [name, (...args) => intercept(name, args, () => run(...args))]));
}

export const diskOf = (dir) => Object.fromEntries((fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])
  .map((name) => [name, fs.readFileSync(path.join(dir, name), 'latin1')]));

export function writeDisk(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text, 'latin1');
}

export async function cli(argv, clock = makeClock()) {
  const output = { out: '', err: '' };
  const code = await runCli(argv, {
    stdout: { write: (text) => { output.out += text; } }, stderr: { write: (text) => { output.err += text; } }, clock,
  });
  return { code, ...output };
}
