// A stamp says which of two changes came later: wall time, a count for changes that share it, and the notebook for
// changes that share both. Every part has a fixed width, so stamps sort as plain text.
import { invalid } from '../errors.js';

const STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z\.(\d{4})\.([a-z][a-z0-9]{1,15})$/;

export const MAX_COUNT = 9999;

export function formatStamp({ wall, count, node }) {
  const time = new Date(wall).toISOString().replace(/[-:.]/g, '');
  return `${time}.${String(count).padStart(4, '0')}.${node}`;
}

export function parseStamp(stamp) {
  const match = typeof stamp === 'string' ? STAMP.exec(stamp) : null;
  if (!match) throw invalid(`not a stamp: ${stamp}`);
  const [, year, month, day, hour, minute, second, ms, count, node] = match;
  const wall = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(ms));
  return { wall, count: Number(count), node };
}

export const isStamp = value => typeof value === 'string' && STAMP.test(value);

// True when stamp `a` came after stamp `b`; anything came after nothing.
export const isLater = (a, b) => b === undefined || b === null || a > b;
