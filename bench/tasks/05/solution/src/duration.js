// Durations as text ('1h 30m') and as whole milliseconds.

const UNITS = [['d', 86400000], ['h', 3600000], ['m', 60000], ['s', 1000], ['ms', 1]];
const ORDER = Object.fromEntries(UNITS.map(([unit], index) => [unit, index]));
const SIZE = Object.fromEntries(UNITS);
const LONG = { d: 'day', h: 'hour', m: 'minute', s: 'second', ms: 'millisecond' };
const PART = /\s*(\d+(?:\.\d+)?)(ms|d|h|m|s)/y;

export function parseDuration(text) {
  if (typeof text !== 'string') throw new TypeError('Duration must be a string');
  const source = text.trim();
  const negative = source.startsWith('-');
  let index = negative ? 1 : 0, total = 0, last = -1;
  while (index < source.length) {
    PART.lastIndex = index;
    const match = PART.exec(source);
    if (!match || ORDER[match[2]] <= last) throw new RangeError(`Invalid duration: ${text}`);
    last = ORDER[match[2]];
    total += Number(match[1]) * SIZE[match[2]];
    index = PART.lastIndex;
  }
  if (last === -1) throw new RangeError(`Invalid duration: ${text}`);
  const rounded = Math.round(total);
  return negative && rounded ? -rounded : rounded;
}

export function formatDuration(ms, { long = false } = {}) {
  if (!Number.isSafeInteger(ms)) throw new TypeError('Duration must be a whole number of milliseconds');
  if (ms === 0) return long ? '0 milliseconds' : '0ms';
  let rest = Math.abs(ms);
  const parts = [];
  for (const [unit, size] of UNITS) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count) parts.push(long ? `${count} ${LONG[unit]}${count === 1 ? '' : 's'}` : `${count}${unit}`);
  }
  return (ms < 0 ? '-' : '') + parts.join(long ? ', ' : ' ');
}
