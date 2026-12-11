import { ValidationError } from './errors.js';

// Lower-cased, trimmed, inner whitespace runs collapsed to one space.
export function normalizeQuery(text) {
  return String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// `"  Sci-Fi & Space!! "` -> `"sci-fi-space"`: lower-case, every run of characters outside a-z0-9 becomes one `-`,
// leading and trailing `-` dropped. Text that leaves nothing is an error.
export function slugify(text) {
  if (typeof text !== 'string') throw new ValidationError('slug source must be a string');
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) throw new ValidationError(`cannot make a slug from "${text}"`);
  return slug;
}

// 1234 -> "$12.34", 5 -> "$0.05", 250000 -> "$2500.00" (no thousands separator).
export function formatCents(cents) {
  if (!Number.isSafeInteger(cents)) throw new ValidationError('cents must be an integer');
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
