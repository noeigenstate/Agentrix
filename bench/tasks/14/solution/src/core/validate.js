const IDENTIFIER = /^[A-Za-z0-9_-]{1,32}$/;
const REASON = /^(HTTP_[1-5]\d\d|NETWORK|TIMEOUT)$/;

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

export function isFiniteJsonValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isFiniteJsonValue);
  return isPlainObject(value) && Object.values(value).every(isFiniteJsonValue);
}

export function isReason(value) {
  return typeof value === 'string' && REASON.test(value);
}
