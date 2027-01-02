// Days are 'YYYY-MM-DD' and months 'YYYY-MM' texts from 2000 to 2099, so comparing the texts compares the times.
const DAY = 86_400_000;

const stamp = (date) => Date.parse(`${date}T00:00:00Z`);
const dayText = (time) => new Date(time).toISOString().slice(0, 10);

export const isMonth = (value) => typeof value === 'string' && /^20\d\d-(0[1-9]|1[0-2])$/.test(value);

export function isDate(value) {
  return typeof value === 'string' && /^20\d\d-\d\d-\d\d$/.test(value) && isMonth(value.slice(0, 7))
    && value.slice(8) >= '01' && value <= lastDay(value.slice(0, 7));
}

export const monthOf = (date) => date.slice(0, 7);
export const firstDay = (month) => `${month}-01`;

export function addMonths(month, count) {
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1 + count;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

export const lastDay = (month) => dayText(stamp(firstDay(addMonths(month, 1))) - DAY);

// How many days `to` is after `from`; 0 on the same day.
export const daysBetween = (from, to) => (stamp(to) - stamp(from)) / DAY;
