// Reads call parameters: every check returns the value to keep or throws INVALID. `first` is the book's first month.
import { isDate, isMonth, monthOf } from './dates.js';
import { BookError } from './errors.js';

export const fail = (code, message, details) => {
  throw new BookError(code, message, details);
};
export const invalid = (message) => fail('INVALID', message);

const when = (test, message) => (value) => (test(value) ? value : invalid(message));
const matching = (pattern, message) => when((value) => typeof value === 'string' && pattern.test(value), message);

export const id = matching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/, 'not an id');
export const currency = matching(/^[A-Z]{3}$/, 'not a currency code');
export const rate = when((value) => typeof value === 'string' && /^(0|[1-9]\d{0,3})(\.\d{1,8})?$/.test(value)
  && /[1-9]/.test(value), 'not a rate');
export const text = when((value) => typeof value === 'string' && value.length >= 1 && value.length <= 200
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value), 'not a plain text of 1 to 200 characters');
export const anyText = when((value) => typeof value === 'string', 'not a text');
export const flag = when((value) => typeof value === 'boolean', 'not true or false');
export const anyDate = when(isDate, 'not a date');
export const anyMonth = when(isMonth, 'not a month');
export const oneOf = (...values) => when((value) => values.includes(value), `not one of ${values.join(', ')}`);
// Adding 0 turns -0 into 0.
export const int = (min, max) => (value) =>
  (Number.isSafeInteger(value) && value >= min && value <= max ? value + 0 : invalid(`not from ${min} to ${max}`));
export const date = (value, first) => (monthOf(anyDate(value)) < first ? invalid('before the first month') : value);
export const month = (value, first) => (anyMonth(value) < first ? invalid('before the first month') : value);

export const nullable = (check) => (value, first) => (value === null ? null : check(value, first));
export const list = (min, max, check) => (value, first) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) invalid(`not a list of ${min} to ${max}`);
  return Array.from(value, (item) => check(item, first));
};

export const optional = (check) => Object.assign((value, first) => check(value, first), { optional: true });

// An object with exactly the fields of `spec`, in the order of `spec`, without the ones left out.
export const object = (spec) => (value, first) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid('not an object');
  const given = new Map(Object.entries(value).filter(([, field]) => field !== undefined));
  const kept = {};
  for (const [name, check] of Object.entries(spec)) {
    if (given.has(name)) kept[name] = check(given.get(name), first);
    else if (!check.optional) invalid(`${name} is missing`);
    given.delete(name);
  }
  if (given.size > 0) invalid(`unknown field ${[...given.keys()][0]}`);
  return kept;
};
