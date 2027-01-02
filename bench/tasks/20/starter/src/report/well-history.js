// How one measure developed at a well: a figure per station day and the change from the day before it.
import { MEASURES, foldValues, formatValue, requireMeasure } from '../domain/measures.js';
import { requireWell } from '../domain/wells.js';
import { dayOf } from '../time/day.js';
import { byText } from '../util/text.js';
import { textTable } from './text-table.js';

export function wellHistory(readings, well, measure) {
  requireWell(well);
  requireMeasure(measure);
  const perDay = new Map();
  for (const reading of readings) {
    if (reading.well !== well || reading.measure !== measure || reading.quality === 'bad') continue;
    const day = dayOf(reading.takenAt);
    perDay.set(day, [...perDay.get(day) ?? [], reading.value]);
  }
  let before = null;
  return [...perDay].sort(([a], [b]) => byText(a, b)).map(([day, values]) => {
    const figure = foldValues(measure, values);
    const change = before === null ? null : Number((figure - before).toFixed(MEASURES[measure].decimals));
    before = figure;
    return { day, count: values.length, figure, change };
  });
}

const signed = (measure, value) => `${value > 0 ? '+' : ''}${formatValue(measure, value)}`;

export function historyText(readings, well, measure) {
  const rows = wellHistory(readings, well, measure);
  const title = `${well} ${requireWell(well).name}: ${MEASURES[measure].title.toLowerCase()}\n\n`;
  if (!rows.length) return `${title}No readings.\n`;
  return title + textTable(
    [{ title: 'Day' }, { title: 'Count', right: true }, { title: 'Figure', right: true }, { title: 'Change', right: true }],
    rows.map(({ day, count, figure, change }) =>
      [day, String(count), formatValue(measure, figure), change === null ? '' : signed(measure, change)]));
}
