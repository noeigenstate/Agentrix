// Which wells were not measured when they should have been.
import { listWells } from '../domain/wells.js';
import { dayOf, daysBetween } from '../time/day.js';

// For every well of the stretch the station days from `first` to `last` without a level reading.
export function findGaps(readings, { first, last, stretch }) {
  const measured = new Set(readings
    .filter(reading => reading.measure === 'level' && reading.quality !== 'bad')
    .map(reading => `${reading.well}|${dayOf(reading.takenAt)}`));
  const days = daysBetween(first, last);
  return listWells(stretch)
    .map(({ id, name }) => ({ well: id, name, days: days.filter(day => !measured.has(`${id}|${day}`)) }))
    .filter(({ days: missing }) => missing.length);
}

// 2026-03-06..2026-03-08, 2026-03-10: neighbouring days are drawn together.
export function joinDays(days) {
  const spans = [];
  for (const day of days) {
    const span = spans.at(-1);
    if (span && daysBetween(span.last, day).length === 2) span.last = day;
    else spans.push({ first: day, last: day });
  }
  return spans.map(({ first, last }) => (first === last ? first : `${first}..${last}`)).join(', ');
}
