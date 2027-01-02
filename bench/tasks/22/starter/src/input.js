// Reading arguments. take(input, fields) checks one argument object and returns a fresh copy of it; every `fields` entry is a
// reader that returns the value or refuses with INVALID. A field whose value is undefined counts as not written.
import { BoardError } from './errors.js';

export const MAX_TIME = 4_102_444_800;

export const invalid = (message) => { throw new BoardError('INVALID', message); };
const reader = (good, what) => (value) => (good(value) ? value : invalid(`expected ${what}`));
const isPlain = (value) => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));

export const id = reader((value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value), 'an id');
export const flag = reader((value) => typeof value === 'boolean', 'true or false');
export const text = (min, max) => reader((value) => typeof value === 'string' && value.length >= min && value.length <= max, `${min} to ${max} characters`);
export const oneOf = (...values) => reader((value) => values.includes(value), values.join(' or '));

export function int(min, max) {
  const read = reader((value) => Number.isSafeInteger(value) && value >= min && value <= max, `a whole number from ${min} to ${max}`);
  return (value) => read(value) + 0;
}
export const time = int(0, MAX_TIME);

// nullOr(id) also takes null; optional(id, null) may be left out and then reads as null.
export const nullOr = (read) => (value) => (value === null ? null : read(value));
export const optional = (read, fallback) => Object.assign((value) => read(value), { optional: true, fallback });

// A list of min to max items. With `key`, no two items may have the same key(item).
export const list = (read, min, max, key = null) => (value) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) invalid(`expected a list of ${min} to ${max}`);
  const items = Array.from(value, (item) => read(item));
  if (key && new Set(items.map(key)).size < items.length) invalid('the same item twice');
  return items;
};

// An object with free names: every name is an id, every value is read by `read`.
export const record = (read, min, max) => (value) => {
  if (!isPlain(value)) invalid('expected an object');
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  if (entries.length < min || entries.length > max) invalid(`expected ${min} to ${max} names`);
  return Object.fromEntries(entries.map(([name, item]) => [id(name), read(item)]));
};

export function take(input = {}, fields = {}) {
  if (!isPlain(input)) invalid('expected an object');
  const extra = Object.keys(input).find((name) => input[name] !== undefined && !Object.hasOwn(fields, name));
  if (extra !== undefined) invalid(`unknown field ${extra}`);
  return Object.fromEntries(Object.entries(fields).map(([name, read]) => {
    const value = Object.hasOwn(input, name) ? input[name] : undefined;
    if (value !== undefined) return [name, read(value)];
    return read.optional ? [name, structuredClone(read.fallback)] : invalid(`missing field ${name}`);
  }));
}
export const object = (fields) => (value) => take(value === undefined ? null : value, fields);
