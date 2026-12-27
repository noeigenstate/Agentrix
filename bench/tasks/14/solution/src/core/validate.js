const IDENTIFIER = /^[A-Za-z0-9_-]{1,32}$/;
const REASON = /^(HTTP_[1-5]\d\d|NETWORK|TIMEOUT)$/;
// Copying and encoding a value recurse, and run out of stack from about 1300 nested levels on.
const MAX_DEPTH = 1000;

export function isIdentifier(value) {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function hasOnlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.has(key));
}

export function isFiniteJsonValue(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (depth === MAX_DEPTH || !(Array.isArray(value) || isPlainObject(value))) return false;
  return Object.values(value).every((item) => isFiniteJsonValue(item, depth + 1));
}

export function isReason(value) {
  return typeof value === 'string' && REASON.test(value);
}
