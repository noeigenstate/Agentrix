// Business-day arithmetic on 'YYYY-MM-DD' dates.

function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}

export function addBusinessDays(dateText, days) {
  const date = new Date(dateText);
  let left = days;
  while (left > 0) {
    date.setDate(date.getDate() + 1);
    if (!isWeekend(date)) left -= 1;
  }
  return date.toISOString().slice(0, 10);
}

export function businessDaysBetween(fromText, toText) {
  const from = new Date(fromText), to = new Date(toText);
  let count = 0;
  for (const date = new Date(from); date <= to; date.setDate(date.getDate() + 1)) {
    if (!isWeekend(date)) count += 1;
  }
  return count;
}
