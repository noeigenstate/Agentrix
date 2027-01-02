import test from 'node:test';
import assert from 'node:assert/strict';
import { readCsv } from '../src/import/csv-reader.js';
import { importPaperSheet, readPaperSheet } from '../src/import/paper-sheet.js';
import { readingsCsv } from '../src/report/csv.js';
import { sheetText } from '../src/report/day-sheet.js';
import { findGaps, joinDays } from '../src/report/gaps.js';
import { permitRows, permitText } from '../src/report/permit.js';
import { totalsOf } from '../src/report/totals.js';
import { historyText, wellHistory } from '../src/report/well-history.js';
import { HOUR, DAY as DAY_MS } from '../src/time/day.js';
import { MINUTE, START, createOffice } from '../sim/kit.js';

const code = expected => error => error.code === expected;
const reading = (given = {}) => ({ id: 'n01:1', well: 'W-03', takenAt: START, measure: 'level', by: 'n01', value: 1.5, note: '',
  quality: 'good', withdrawn: false, ...given });

test('totals count every reading but leave bad ones out of the figure', () => {
  const readings = [reading(), reading({ value: 2.5 }), reading({ value: 40, quality: 'bad' }), reading({ measure: 'purge', value: 12 })];
  assert.deepEqual(totalsOf(readings), [{ measure: 'level', count: 3, figure: 2, fold: 'mean' }, { measure: 'purge', count: 1, figure: 12, fold: 'sum' }]);
  assert.deepEqual(totalsOf([reading({ quality: 'bad' })]), [{ measure: 'level', count: 1, figure: null, fold: 'mean' }]);
});

test('a sheet lists its readings and their totals', () => {
  const text = sheetText('W-03', '2026-03-06', [reading({ note: 'lid\nopen' }), reading({ id: 'n02:4', by: 'n02', value: 2 })]);
  assert.equal(text, `W-03 Salt marsh (north), station day 2026-03-06

Time              Reading  By   Measure    Value  Quality  Note
----------------  -------  ---  -------  -------  -------  --------
2026-03-06 12:00  n01:1    n01  level    1.500 m  good     lid open
2026-03-06 12:00  n02:4    n02  level    2.000 m  good

Measure  Count   Figure  How
-------  -----  -------  ----
level        2  1.750 m  mean
`);
  assert.match(sheetText('W-03', '2026-03-06', []), /No readings/);
});

test('CSV quotes what needs it and disarms formulas', () => {
  const text = readingsCsv([reading({ note: 'two "dogs", wet' }), reading({ note: '=1+1' })]);
  const [head, first, second] = text.split('\r\n');
  assert.equal(head, 'id,well,takenAt,measure,value,quality,by,note');
  assert.equal(first, 'n01:1,W-03,2026-03-06T12:00:00.000Z,level,1.5,good,n01,"two ""dogs"", wet"');
  assert.ok(second.endsWith(",'=1+1"));
});

test('CSV is read with quotes, line ends of both kinds and line numbers', () => {
  assert.deepEqual(readCsv('\uFEFFa,b\r\n"x\ny","1 ""2"""\n\nlast,'), [
    { line: 1, cells: ['a', 'b'] }, { line: 2, cells: ['x\ny', '1 "2"'] }, { line: 5, cells: ['last', ''] }]);
  for (const bad of ['"open', 'a"b', '"a"b']) assert.throws(() => readCsv(bad), code('INVALID'));
});

test('gaps are days without a usable level', () => {
  const readings = [reading(), reading({ takenAt: START + DAY_MS, quality: 'bad' }), reading({ takenAt: START + 2 * DAY_MS, measure: 'purge' })];
  const gap = findGaps(readings, { first: '2026-03-06', last: '2026-03-08', stretch: 'north' }).find(({ well }) => well === 'W-03');
  assert.deepEqual(gap.days, ['2026-03-07', '2026-03-08']);
  assert.equal(joinDays(['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-10']), '2026-03-06..2026-03-08, 2026-03-10');
});

test('a history has one figure per station day and its change', () => {
  const readings = [reading({ takenAt: START + DAY_MS, value: 2 }), reading(), reading({ value: 2.5 }), reading({ well: 'W-04' })];
  assert.deepEqual(wellHistory(readings, 'W-03', 'level'), [
    { day: '2026-03-06', count: 2, figure: 2, change: null }, { day: '2026-03-07', count: 1, figure: 2, change: 0 }]);
  assert.match(historyText(readings, 'W-04', 'level'), /W-04 Ferry ramp: water level/);
});

test('the discharge report adds up the litres of the month sheet by sheet', async () => {
  const { notebooks: { n01 }, hub } = createOffice(['n01']);
  n01.record({ well: 'W-03', measure: 'purge', value: 30 });
  n01.record({ well: 'W-03', measure: 'purge', value: 12.5, takenAt: START + DAY_MS });
  n01.record({ well: 'W-05', measure: 'purge', value: 100, quality: 'bad' });
  const wrong = n01.record({ well: 'W-05', measure: 'purge', value: 7 });
  n01.withdraw(wrong);
  n01.record({ well: 'W-05', measure: 'purge', value: 8, takenAt: START - 40 * DAY_MS });
  await n01.sync();
  assert.deepEqual(permitRows(hub, '2026-03'), [{ well: 'W-03', days: 2, litres: 42.5 }]);
  assert.match(permitText(hub, '2026-03'), /all\s+42\.5 L\n\nwithin the permitted 20000 L/);
});

const PAPER = `well,time,measure,value,unit,note
W-03,2026-03-05T22:10Z,level,"4,5",ft,night shift
W-03,2026-03-05T22:15Z,purge,10,gal,
W-04,2026-03-05T23:00Z,temperature,11.5,,`;

test('a paper sheet becomes readings, one visit per well', async () => {
  const { notebooks: { n01 }, links } = createOffice(['n01']);
  const ids = importPaperSheet(n01, PAPER);
  assert.deepEqual(ids.map(id => n01.reading(id).value), [1.372, 37.9, 11.5]);
  assert.equal(n01.reading(ids[0]).takenAt, Date.UTC(2026, 2, 5, 22, 10));
  await n01.sync();
  const { ops } = links.n01.sent.find(message => message.type === 'deliver');
  assert.equal(ops[0].visit, ops[1].visit);
  assert.notEqual(ops[1].visit, ops[2].visit);
});

test('a paper sheet with a bad line is refused as a whole', () => {
  const text = `${PAPER}\nW-03,yesterday,level,1,m,\nW-77,2026-03-05T22:10Z,level,1,m,\nW-03,2026-03-05T22:10Z,level,1,gal,`;
  assert.throws(() => readPaperSheet(text), error => error.code === 'INVALID' && error.problems.map(({ line }) => line).join() === '5,6,7');
  assert.throws(() => readPaperSheet('a,b\n1,2'), code('INVALID'));
});

test('a night shift stays on the sheet of the day it began', async () => {
  const { notebooks: { n01 }, hub } = createOffice(['n01']);
  const late = n01.record({ well: 'W-06', measure: 'level', value: 1, takenAt: START + 17 * HOUR });
  const early = n01.record({ well: 'W-06', measure: 'level', value: 2, takenAt: START + 19 * HOUR - MINUTE });
  await n01.sync();
  assert.deepEqual(hub.sheet('W-06', '2026-03-06').map(({ id }) => id), [late]);
  assert.deepEqual(hub.sheet('W-06', '2026-03-07').map(({ id }) => id), [early]);
});
