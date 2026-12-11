// Five-field cron expressions evaluated in UTC: parsing, matching and finding runs.

export class CronError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CronError';
  }
}

const ALIASES = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const FIELDS = [
  { key: 'minute', min: 0, max: 59 }, { key: 'hour', min: 0, max: 23 }, { key: 'dayOfMonth', min: 1, max: 31 },
  { key: 'month', min: 1, max: 12, names: MONTHS, offset: 1 }, { key: 'dayOfWeek', min: 0, max: 7, names: DAYS, offset: 0, star: 6 },
];
const MINUTE = 60000, DAY = 86400000, WINDOW_YEARS = 10;

function fieldValue(text, field) {
  let value;
  if (/^\d+$/.test(text)) value = Number(text);
  else if (field.names && field.names.includes(text.toUpperCase())) value = field.names.indexOf(text.toUpperCase()) + field.offset;
  else throw new CronError(`invalid value ${JSON.stringify(text)}`);
  if (value < field.min || value > field.max) throw new CronError(`value ${text} out of range`);
  return value;
}

function parseItem(item, field, into) {
  const parts = item.split('/');
  if (parts.length > 2) throw new CronError(`invalid item ${JSON.stringify(item)}`);
  let step = 1;
  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[1]) || Number(parts[1]) < 1) throw new CronError(`invalid step in ${JSON.stringify(item)}`);
    step = Number(parts[1]);
  }
  let start, end;
  if (parts[0] === '*') [start, end] = [field.min, field.star ?? field.max];
  else if (parts[0].includes('-')) {
    const bounds = parts[0].split('-');
    if (bounds.length !== 2) throw new CronError(`invalid range ${JSON.stringify(item)}`);
    [start, end] = bounds.map(bound => fieldValue(bound, field));
    if (start > end) throw new CronError(`range ${parts[0]} runs backwards`);
  } else {
    if (parts.length === 2) throw new CronError(`a step needs * or a range: ${JSON.stringify(item)}`);
    start = end = fieldValue(parts[0], field);
  }
  for (let value = start; value <= end; value += step) into.add(field.key === 'dayOfWeek' && value === 7 ? 0 : value);
}

function parseField(text, field) {
  const values = new Set();
  for (const item of text.split(',')) {
    if (!item) throw new CronError(`empty item in ${JSON.stringify(text)}`);
    parseItem(item, field, values);
  }
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expression) {
  if (typeof expression !== 'string') throw new TypeError('expression must be a string');
  let text = expression.trim();
  if (text.startsWith('@')) {
    const alias = ALIASES[text.toLowerCase()];
    if (!alias) throw new CronError(`unknown alias ${text}`);
    text = alias;
  }
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new CronError('expected five fields');
  const parsed = {};
  FIELDS.forEach((field, index) => { parsed[field.key] = parseField(parts[index], field); });
  return { ...parsed, domRestricted: parts[2] !== '*', dowRestricted: parts[4] !== '*' };
}

function resolve(expressionOrParsed) {
  if (typeof expressionOrParsed === 'string') return parseCron(expressionOrParsed);
  const spec = expressionOrParsed;
  if (spec && typeof spec === 'object' && FIELDS.every(field => Array.isArray(spec[field.key]))
    && typeof spec.domRestricted === 'boolean' && typeof spec.dowRestricted === 'boolean') return spec;
  throw new TypeError('expected a cron expression or a parseCron result');
}

function checkDate(date, name) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new TypeError(`${name} must be a valid Date`);
  return date.getTime();
}

function checkCount(count, name) {
  if (!Number.isInteger(count) || count < 0) throw new RangeError(`${name} must be a non-negative integer`);
}

function dayMatches(spec, day) {
  const date = new Date(day);
  if (!spec.month.includes(date.getUTCMonth() + 1)) return false;
  const dom = spec.dayOfMonth.includes(date.getUTCDate()), dow = spec.dayOfWeek.includes(date.getUTCDay());
  return spec.domRestricted && spec.dowRestricted ? dom || dow : dom && dow;
}

const dayStart = time => time - (((time % DAY) + DAY) % DAY);

export function matchesCron(expressionOrParsed, date) {
  const spec = resolve(expressionOrParsed);
  const time = checkDate(date, 'date');
  const value = new Date(time);
  return dayMatches(spec, dayStart(time))
    && spec.hour.includes(value.getUTCHours()) && spec.minute.includes(value.getUTCMinutes());
}

// Whole-minute run times of one UTC day, in ascending order.
function dayTimes(spec, day) {
  return spec.hour.flatMap(hour => spec.minute.map(minute => day + hour * 3600000 + minute * MINUTE));
}

const shiftYears = (time, years) => { const date = new Date(time); date.setUTCFullYear(date.getUTCFullYear() + years); return date.getTime(); };

// First run at or after `from` (direction 1) or at or before it (direction -1), within the ten-year window.
function findRun(spec, from, direction) {
  const limit = shiftYears(from, WINDOW_YEARS * direction);
  for (let day = dayStart(from); direction > 0 ? day <= limit : day + DAY > limit; day += DAY * direction) {
    if (!dayMatches(spec, day)) continue;
    const times = dayTimes(spec, day);
    if (direction < 0) times.reverse();
    const hit = times.find(time => (direction > 0 ? time >= from && time <= limit : time <= from && time >= limit));
    if (hit !== undefined) return hit;
  }
  throw new CronError(`no run within ${WINDOW_YEARS} years`);
}

function runs(expressionOrParsed, fromDate, count, direction) {
  const spec = resolve(expressionOrParsed);
  const from = checkDate(fromDate, 'fromDate');
  checkCount(count, 'count');
  const found = [];
  let cursor = direction > 0 ? Math.floor(from / MINUTE) * MINUTE + MINUTE : Math.ceil(from / MINUTE) * MINUTE - MINUTE;
  while (found.length < count) {
    const hit = findRun(spec, cursor, direction);
    found.push(new Date(hit));
    cursor = hit + MINUTE * direction;
  }
  return found;
}

export function nextRuns(expressionOrParsed, fromDate, count = 1) {
  return runs(expressionOrParsed, fromDate, count, 1);
}

export function prevRuns(expressionOrParsed, fromDate, count = 1) {
  return runs(expressionOrParsed, fromDate, count, -1);
}

export function betweenRuns(expressionOrParsed, startDate, endDate, { limit = 1000 } = {}) {
  const spec = resolve(expressionOrParsed);
  const start = checkDate(startDate, 'startDate'), end = checkDate(endDate, 'endDate');
  checkCount(limit, 'limit');
  if (end < start) throw new RangeError('endDate is before startDate');
  const found = [];
  for (let day = dayStart(start); day <= end && found.length < limit; day += DAY) {
    if (!dayMatches(spec, day)) continue;
    for (const time of dayTimes(spec, day)) {
      if (time >= start && time <= end && found.length < limit) found.push(new Date(time));
    }
  }
  return found;
}
