// The sheet of one well and station day as it is printed and hung up at the office.
import { formatValue } from '../domain/measures.js';
import { requireWell } from '../domain/wells.js';
import { formatMinute } from '../time/format.js';
import { oneLine, shorten } from '../util/text.js';
import { textTable } from './text-table.js';
import { totalsOf } from './totals.js';

const NOTE_WIDTH = 60;
const LINES = [{ title: 'Time' }, { title: 'Reading' }, { title: 'By' }, { title: 'Measure' }, { title: 'Value', right: true },
  { title: 'Quality' }, { title: 'Note' }];
const TOTALS = [{ title: 'Measure' }, { title: 'Count', right: true }, { title: 'Figure', right: true }, { title: 'How' }];

const lineOf = reading => [formatMinute(reading.takenAt), reading.id, reading.by, reading.measure,
  formatValue(reading.measure, reading.value), reading.quality, shorten(oneLine(reading.note), NOTE_WIDTH)];

const totalOf = ({ measure, count, figure, fold }) =>
  [measure, String(count), figure === null ? '-' : formatValue(measure, figure), fold];

export function sheetText(well, day, readings) {
  const { name, stretch } = requireWell(well);
  const title = `${well} ${name} (${stretch}), station day ${day}\n\n`;
  if (!readings.length) return `${title}No readings.\n`;
  return `${title}${textTable(LINES, readings.map(lineOf))}\n${textTable(TOTALS, totalsOf(readings).map(totalOf))}`;
}
