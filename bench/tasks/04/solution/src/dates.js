// Business-day arithmetic on 'YYYY-MM-DD' dates, in UTC so the machine's time zone never moves a date.

const DAY = 86400000;

function parse(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text));
  if (!match) throw new RangeError(`Invalid date: ${text}`);
  const [year, month, day] = match.slice(1).map(Number);
  const time = Date.UTC(year, month - 1, day), date = new Date(time);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new RangeError(`Invalid date: ${text}`);
  return time;
}

const format = time => new Date(time).toISOString().slice(0, 10);

function businessDay(time, holidays) {
  const day = new Date(time).getUTCDay();
  return day !== 0 && day !== 6 && !holidays.has(format(time));
}

export function addBusinessDays(dateText, days, { holidays = [] } = {}) {
  let time = parse(dateText);
  const skip = new Set(holidays), step = days < 0 ? -1 : 1;
  for (let left = Math.abs(days); left > 0;) {
    time += step * DAY;
    if (businessDay(time, skip)) left -= 1;
  }
  return format(time);
}

export function businessDaysBetween(fromText, toText, { holidays = [] } = {}) {
  const from = parse(fromText), to = parse(toText), skip = new Set(holidays);
  if (to < from) return -businessDaysBetween(toText, fromText, { holidays });
  let count = 0;
  for (let time = from + DAY; time <= to; time += DAY) if (businessDay(time, skip)) count += 1;
  return count;
}
