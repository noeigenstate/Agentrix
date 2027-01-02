// src/hub/sheet-rebuild.js: an index built anew has one line per record, also where the log has holes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compact } from './src/hub/compactor.js';
import { createSheets } from './src/hub/sheets.js';
import { dayOf } from './src/time/day.js';
import { addTo, createStory, deliveriesOf, logOf, point, rounds } from './kit.js';
import { madeAmend, madeRecord } from './sim/kit.js';

const here = name => fileURLToPath(new URL(name, import.meta.url));

// The module takes its index from sheets.js by name. It is tried beside the grader's sheets.js, which posts whatever it is
// given (I19); where the project's own one offers more than docs/interfaces.md says and that is used, beside its own.
async function besideOwnSheets(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidewell-hidden-')), module = path.join(dir, 'src/hub/sheet-rebuild.js');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  fs.cpSync(here('../src'), path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(here('src/hub/sheets.js'), path.join(dir, 'src/hub/sheets.js'));
  try { return await import(pathToFileURL(module).href); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return import('../src/hub/sheet-rebuild.js');
  }
}

// Every line of an index as 'well day reading', and what the records of a log ask for.
const linesOf = sheets => sheets.keys().flatMap(({ well, day }) => sheets.lines(well, day).map(reading => `${well} ${day} ${reading}`)).sort();
const wanted = ops => ops.filter(op => op.type === 'record').map(op => `${op.well} ${dayOf(op.takenAt)} ${op.reading}`).sort();
const opsIn = log => log.entriesAfter(0).map(entry => entry.op);

function same(sheets, log, message) {
  assert.deepEqual(linesOf(sheets), wanted(opsIn(log)), message);
  assert.equal(sheets.through(), log.lastSeq());
}

const record = (number, hours = 0) => madeRecord('n01', number, number, { takenAt: madeRecord('n01', 1, 0).takenAt + hours * 3_600_000 });
const amend = number => madeAmend('n01', number, number, 'n01:1', { value: number });
const single = ops => ops.map(op => ({ notebook: 'n01', ops: [op] }));
// Logs that lose something in a sealed segment which ends with records; the numbers say which.
const HOLES = [
  single([record(1), amend(2), amend(3), record(4), record(5)]),
  single([record(1), amend(2), amend(3), amend(4), record(5), amend(6), record(7), record(8), record(9, 20)]),
  [{ notebook: 'n01', ops: [record(1), amend(2)] }, { notebook: 'n01', ops: [amend(3), record(4, 24), record(5, 24), record(6)] }, ...single([amend(7), record(8)])],
];
const randomLog = random => deliveriesOf(random, createStory(random, { readings: 4, changes: 36 }));

point('[S14, I20] an index built anew from a tidied log has every record once', besideOwnSheets, async ({ rebuildSheets, random }) => {
  for (const deliveries of [[], single([record(1)]), ...HOLES]) {
    const { log, open } = logOf(deliveries);
    same(rebuildSheets(log), log, 'before tidying');
    compact(log);
    same(rebuildSheets(log), log, 'after tidying');
    same(rebuildSheets(open()), log, 'after a restart');
  }
  await rounds(random, 50, round => {
    const { log } = logOf(randomLog(round), { segmentOps: round.int(3, 12) });
    compact(log);
    same(rebuildSheets(log), log);
  });
});

point('[S9, S14, I20] an index stored after it was built anew is caught up with and stays right', besideOwnSheets, async ({ rebuildSheets, catchUp, random }) => {
  function check(deliveries, { segmentOps = 4, lostAt }) {
    const { log } = logOf(deliveries.slice(0, lostAt), { segmentOps });
    compact(log);
    const stored = JSON.parse(JSON.stringify(rebuildSheets(log).dump()));
    deliveries.slice(lostAt).forEach(delivery => addTo(log, delivery));
    compact(log);
    const sheets = catchUp(createSheets(stored), log);
    same(sheets, log, 'caught up with');
    same(catchUp(sheets, log), log, 'caught up with twice');
  }
  for (const deliveries of HOLES) for (let lostAt = 1; lostAt <= deliveries.length; lostAt++) check(deliveries, { lostAt });
  await rounds(random, 40, round => {
    const deliveries = randomLog(round);
    check(deliveries, { segmentOps: round.int(3, 10), lostAt: round.int(5, deliveries.length) });
  });
});

point('[S14, I19, I20] an index that grew, one that was stored and one built anew are the same', besideOwnSheets, async ({ rebuildSheets, catchUp, random }) => {
  function check(deliveries, { segmentOps = 4, every = 3 } = {}) {
    const { log } = logOf([], { segmentOps }), grown = createSheets();
    let kept = grown.dump();
    deliveries.forEach((delivery, nth) => {
      const { firstSeq, lastSeq } = addTo(log, delivery);
      log.entriesAfter(firstSeq - 1).forEach(entry => grown.post(entry));
      grown.markThrough(lastSeq);
      if ((nth + 1) % every === 0) compact(log);
      const anew = rebuildSheets(log);
      assert.deepEqual([linesOf(anew), anew.through()], [linesOf(grown), lastSeq], `after delivery ${nth + 1}`);
      if (nth % 4 === 0) kept = JSON.parse(JSON.stringify(grown.dump()));
      assert.deepEqual(linesOf(catchUp(createSheets(kept), log)), linesOf(grown));
    });
  }
  HOLES.forEach(deliveries => check(deliveries));
  HOLES.forEach(deliveries => check(deliveries, { segmentOps: 2, every: 1 }));
  await rounds(random, 15, round => check(randomLog(round), { segmentOps: round.int(3, 10), every: round.int(1, 8) }));
});

point('[S10, S14, I17] segments of any length, empty ones too, are counted by their numbers', besideOwnSheets, async ({ rebuildSheets, random }) => {
  const check = (deliveries, segmentOps, empty = 0) => {
    const { log } = logOf(deliveries, { segmentOps });
    compact(log);
    assert.ok(log.sealed().filter(segment => !segment.entries.length).length >= empty);
    same(rebuildSheets(log), log);
  };
  // One segment loses all it had; in the second log it is the last sealed one.
  const ops = [record(1), record(2), amend(3), amend(4), record(5), record(6), amend(7), record(8), record(9)];
  check(single(ops), 2, 1);
  check(single([record(1), amend(9), amend(3), amend(4), record(10)]), 2, 1);
  // Deliveries are never split, so a segment may be much longer than it should.
  check([{ notebook: 'n01', ops: [record(1), ...[2, 3, 4, 5, 6].map(amend), record(7), record(8)] }, ...single([record(9), amend(10)])], 2);
  check([...single([record(1)]), { notebook: 'n01', ops: [amend(2), amend(3), record(4), record(5)] }, { notebook: 'n01', ops: [record(6), record(7)] }], 2);
  await rounds(random, 50, round => check(deliveriesOf(round, createStory(round, { readings: 2, changes: 40 }), { most: round.int(1, 12) }), round.int(1, 6)));
});
