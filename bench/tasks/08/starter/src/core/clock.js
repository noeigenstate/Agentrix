import { ValidationError } from './errors.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isUtcDate(text) {
  if (typeof text !== 'string' || !DATE.test(text)) return false;
  const ms = Date.parse(`${text}T00:00:00.000Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(text);
}

function parseUtcDate(text) {
  if (!isUtcDate(text)) throw new ValidationError(`invalid date: ${text}`);
  return Date.parse(`${text}T00:00:00.000Z`);
}

// `2026-03-01T10:00:00.000Z` for a Date, always in UTC.
export function toUtcIso(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new ValidationError('invalid Date');
  return date.toISOString();
}

// `2026-03-01`: the UTC calendar day of a Date.
export function toUtcDate(date) {
  return toUtcIso(date).slice(0, 10);
}

// The `YYYY-MM-DD` day `days` days after (or before, when negative) a `YYYY-MM-DD` day.
export function addUtcDays(date, days) {
  if (!Number.isInteger(days)) throw new ValidationError('days must be an integer');
  return new Date(parseUtcDate(date) + days * DAY_MS).toISOString().slice(0, 10);
}

// Whole days from `from` to `to` (both `YYYY-MM-DD`); negative when `to` is earlier.
export function diffUtcDays(from, to) {
  return Math.round((parseUtcDate(to) - parseUtcDate(from)) / DAY_MS);
}
