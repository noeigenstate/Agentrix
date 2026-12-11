import { ValidationError } from './errors.js';
import { isUtcDate } from './clock.js';

// Returns the trimmed text; `max` limits its length.
export function requireNonEmptyString(value, field, { max = Infinity } = {}) {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${field} must be a non-empty string`);
  const text = value.trim();
  if (text.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return text;
}

// `undefined` or `null` gives `fallback`; otherwise like requireNonEmptyString but the trimmed text may be empty.
export function optionalString(value, field, { max = Infinity, fallback = '' } = {}) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const text = value.trim();
  if (text.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return text;
}

export function requirePositiveInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) throw new ValidationError(`${field} must be a positive integer`);
  return value;
}

export function requireNonNegativeInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new ValidationError(`${field} must be a non-negative integer`);
  return value;
}

export function requireUtcDate(value, field) {
  if (!isUtcDate(value)) throw new ValidationError(`${field} must be a YYYY-MM-DD date`);
  return value;
}

export function requireEnum(value, field, allowed) {
  if (!allowed.includes(value)) throw new ValidationError(`${field} must be one of ${allowed.join(', ')}`);
  return value;
}

// Tags are trimmed and lower-cased, 1-32 characters each, duplicates dropped (first one kept), at most 20.
export function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags)) throw new ValidationError('tags must be an array');
  const unique = new Set(tags.map(tag => {
    if (typeof tag !== 'string') throw new ValidationError('each tag must be a string');
    const text = tag.trim().toLowerCase();
    if (text.length < 1 || text.length > 32) throw new ValidationError('each tag must be 1-32 characters');
    return text;
  }));
  if (unique.size > 20) throw new ValidationError('at most 20 tags');
  return [...unique];
}
