// Input checks. shape() turns a caller's object into one with exactly the listed fields, or throws INVALID.
import { HallError } from './errors.js';
import { SLOT } from './model.js';

export const invalid = (message = 'the input is not valid') => { throw new HallError('INVALID', message); };
export const isInt = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const matches = (pattern) => (value) => typeof value === 'string' && pattern.test(value);
const isId = matches(ID);

export const id = { test: isId };
export const personId = { test: (value) => isId(value) && value !== 'system' };
export const requestId = { test: matches(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/) };
export const numbered = (letter) => ({ test: matches(new RegExp(`^${letter}[1-9]\\d{0,14}$`)) });
export const name = {
  test: (value) => typeof value === 'string' && value.length >= 1 && value.length <= 60
    && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value),
};
export const text = { test: (value) => typeof value === 'string' && value.length <= 200 };
export const flag = { test: (value) => typeof value === 'boolean' };
export const int = (min, max) => ({ test: (value) => isInt(value, min, max) });
export const amount = { test: (value) => isInt(value, -1_000_000, 1_000_000) && value !== 0 };
export const time = int(0);
export const slotTime = { test: (value) => isInt(value) && value % SLOT === 0 };
export const oneOf = (...values) => ({ test: (value) => values.includes(value) });
export const nullOr = (rule) => ({ test: (value) => value === null || rule.test(value) });
export const quantities = (min) => ({
  test: (value) => isObject(value) && Object.entries(value).every(([key, qty]) => isId(key) && isInt(qty, min, 100_000)),
});
export const buffer = { test: (value) => isInt(value, 0, 120) && value % 15 === 0 };
export const optional = (rule, fallback) => ({ ...rule, optional: true, fallback });

export function shape(value, spec) {
  if (!isObject(value)) invalid();
  const given = Object.entries(value).filter(([, item]) => item !== undefined);
  for (const [key] of given) if (!Object.hasOwn(spec, key)) invalid(`unknown field ${key}`);
  const out = Object.fromEntries(given);
  for (const [key, rule] of Object.entries(spec)) {
    if (Object.hasOwn(out, key)) {
      if (!rule.test(out[key])) invalid(`${key} is not valid`);
    } else if (!rule.optional) invalid(`${key} is missing`);
    else if (rule.fallback !== undefined) out[key] = rule.fallback;
  }
  return out;
}

export function checkSpan({ start, end }, maxSlots = Infinity) {
  if (start >= end || end - start > maxSlots * SLOT) invalid('the time span is not valid');
}
