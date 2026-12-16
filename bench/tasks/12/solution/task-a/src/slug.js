// URL slugs made from titles.

const LETTERS = { 'ß': 'ss', 'æ': 'ae', 'ø': 'o' };
const SEPARATORS = new Set(['-', '_', '.']);

function readOptions({ maxLength = 60, separator = '-' } = {}) {
  if (!Number.isInteger(maxLength) || maxLength < 1) throw new RangeError('maxLength must be a positive integer');
  if (!SEPARATORS.has(separator)) throw new RangeError('separator must be one of - _ .');
  return { maxLength, separator };
}

function words(text) {
  return String(text).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[ßæø]/g, letter => LETTERS[letter]).replace(/['’]/g, '').replace(/&/g, ' and ')
    .split(/[^a-z0-9]+/).filter(Boolean);
}

// Whole words up to maxLength; a first word longer than that is cut.
function fit(list, maxLength, separator) {
  let slug = '';
  for (const word of list) {
    const next = slug ? slug + separator + word : word;
    if (next.length > maxLength) return slug || word.slice(0, maxLength);
    slug = next;
  }
  return slug;
}

export function slugify(text, options) {
  const { maxLength, separator } = readOptions(options);
  return fit(words(text), maxLength, separator);
}

export function uniqueSlug(text, taken, options) {
  const { maxLength, separator } = readOptions(options);
  const used = new Set(taken);
  const found = words(text);
  const list = found.length ? found : ['untitled'];
  const base = fit(list, maxLength, separator);
  if (!used.has(base)) return base;
  for (let number = 2; ; number += 1) {
    const suffix = separator + number;
    const candidate = fit(list, maxLength - suffix.length, separator) + suffix;
    if (!used.has(candidate)) return candidate;
  }
}
