const IDENTIFIER = /^[A-Za-z0-9_-]{1,32}$/;

export function isIdentifier(value) {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
