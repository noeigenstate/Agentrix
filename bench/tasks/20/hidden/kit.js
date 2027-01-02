// What the points share: one test per point, seeded changes of several people, and what has to come of a set of changes,
// worked out from docs/rules.md alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { createMemDisk } from './src/disk/mem-disk.js';
import { openLog } from './src/hub/log.js';
import { createRandom } from './src/util/prng.js';
import { START, madeAmend, madeRecord, madeWithdraw } from './sim/kit.js';

export const MINUTE = 60_000, HOUR = 60 * MINUTE;
const SEED = Number(process.env.TIDEWELL_SEED ?? process.env.BENCH_SEED ?? randomInt(2 ** 31));

// A point imports what it tests itself, so a missing module costs only the points that need it. `load` is a file under the
// project's src/ or a function that gives the module.
export function point(title, load, run) {
  test(title, { timeout: 120_000 }, async t => {
    const seed = [...title].reduce((hash, letter) => (hash * 31 + letter.charCodeAt(0)) >>> 0, SEED);
    t.diagnostic(`TIDEWELL_SEED=${SEED}`);
    const module = typeof load === 'string' ? await import(`../src/${load}`) : await load(t);
    await run({ ...module, t, random: createRandom(seed) });
  });
}

// Runs `check` with so many generators of their own; a failure says in which round.
export async function rounds(random, count, check) {
  for (let round = 1; round <= count; round++) {
    const seed = random.int(1, 2 ** 31);
    try { await check(createRandom(seed), round); } catch (error) {
      error.message = `round ${round}, seed ${seed}: ${error.message}`;
      throw error;
    }
  }
}

export const NOTEBOOKS = ['n01', 'n02', 'n03', 'n04'];
const WELLS = ['W-01', 'W-03', 'W-11'];

// What several people do who do not know of each other: first some readings everybody has, then for each of them a row of
// changes and new readings with their own rising stamps, which overlap with those of the others.
export function createStory(random, { people = 3, readings = 5, changes = 30, withdrawals = 0.06, inTurn = false } = {}) {
  const notebooks = NOTEBOOKS.slice(0, people), numbers = {}, minutes = {};
  let serial = 0, turn = readings;
  const number = notebook => { numbers[notebook] = (numbers[notebook] ?? 0) + random.int(1, 3); return numbers[notebook]; };
  const newRecord = (notebook, minute) => {
    serial += 1;
    return madeRecord(notebook, number(notebook), minute, { well: random.pick(WELLS), takenAt: START + random.int(0, 60) * HOUR,
      fields: { value: serial / 100, note: `first ${serial}` } });
  };
  const first = Array.from({ length: readings }, (_, at) => newRecord(notebooks[at % people], at));
  const known = Object.fromEntries(notebooks.map(notebook => [notebook, first.map(op => op.reading)]));
  const later = Array.from({ length: changes }, () => {
    const notebook = random.pick(notebooks), reading = random.pick(known[notebook]);
    minutes[notebook] = (minutes[notebook] ?? readings + random.int(0, changes)) + random.int(1, 3);
    const minute = inTurn ? turn += 1 : minutes[notebook];
    if (random.chance(0.2)) {
      const op = newRecord(notebook, minute);
      known[notebook].push(op.reading);
      return op;
    }
    if (random.chance(withdrawals)) return madeWithdraw(notebook, number(notebook), minute, reading);
    serial += 1;
    const kind = random.int(1, 7);
    return madeAmend(notebook, number(notebook), minute, reading, { ...(kind & 1 && { value: serial / 100 }), ...(kind & 2 && { note: `note ${serial}` }),
      ...(kind & 4 && { quality: random.pick(['good', 'doubtful', 'bad']) }) });
  });
  return { notebooks, first, later };
}

// The same changes as the hub may get them: whoever has a line sends the next few of their own.
export function deliveriesOf(random, { notebooks, first, later }, { most = 4 } = {}) {
  const deliveries = first.map(op => ({ notebook: op.notebook, ops: [op] }));
  const waiting = new Map(notebooks.map(notebook => [notebook, later.filter(op => op.notebook === notebook)]));
  while ([...waiting.values()].some(ops => ops.length)) {
    const notebook = random.pick(notebooks.filter(id => waiting.get(id).length));
    deliveries.push({ notebook, ops: waiting.get(notebook).splice(0, random.int(1, most)) });
  }
  return deliveries;
}

export const addTo = (log, { notebook, ops }) => log.append({ key: `${notebook}:${ops[0].number}`, notebook, at: START, ops });

export function logOf(deliveries, { segmentOps = 4, disk = createMemDisk() } = {}) {
  const open = () => openLog(disk.attach(), { segmentOps });
  const log = open();
  deliveries.forEach(delivery => addTo(log, delivery));
  return { log, disk, open };
}

const byId = (a, b) => (a.id < b.id ? -1 : 1);

// The readings that follow from a set of ops in any order (R7 to R11), withdrawn ones too, as I1 shows them.
export function readingsFrom(ops) {
  const found = new Map();
  for (const { reading } of ops) {
    if (found.has(reading)) continue;
    const own = ops.filter(op => op.reading === reading), record = own.find(op => op.type === 'record');
    const field = name => own.filter(op => op.fields && name in op.fields).sort((a, b) => (a.stamp < b.stamp ? 1 : -1))[0].fields[name];
    found.set(reading, record && { id: reading, well: record.well, takenAt: record.takenAt, measure: record.measure, by: record.notebook,
      value: field('value'), note: field('note'), quality: field('quality'), withdrawn: own.some(op => op.type === 'withdraw') });
  }
  return [...found.values()].filter(Boolean).sort(byId);
}

export const shownBy = table => table.views({ withdrawn: true }).sort(byId);

export async function failure(work) {
  try { await work(); } catch (error) {
    if (typeof error.code !== 'string' || error instanceof assert.AssertionError) throw error;
    return error.code;
  }
  return null;
}
