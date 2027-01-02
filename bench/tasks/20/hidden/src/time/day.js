// A station day runs from 06:00 UTC to 06:00 UTC the next morning, as the tide tables do, so that the readings of one
// night shift stay on one sheet. It is named after the date it starts on.
import { invalid } from '../errors.js';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const DAY_STARTS = 6 * HOUR;
const NAME = /^\d{4}-\d{2}-\d{2}$/;

export const dayOf = time => new Date(time - DAY_STARTS).toISOString().slice(0, 10);

export function requireDay(value) {
  const start = typeof value === 'string' && NAME.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== value) throw invalid(`not a day: ${value}`);
  return value;
}

// The span of a station day: from its first millisecond up to, not including, the next day's first.
export function spanOf(day) {
  const from = Date.parse(`${requireDay(day)}T00:00:00Z`) + DAY_STARTS;
  return { from, to: from + DAY };
}

export function addDays(day, count) {
  return dayOf(spanOf(day).from + count * DAY);
}

export function daysBetween(first, last) {
  const days = [];
  for (let day = requireDay(first); day <= requireDay(last); day = addDays(day, 1)) days.push(day);
  return days;
}
