import { ValidationError } from './errors.js';

export const ID_PREFIXES = Object.freeze(['run', 'lse', 'dlq', 'tx', 'hld', 'tok']);

function invalid(field) {
  throw new ValidationError('Invalid ' + field, { details: { field } });
}

function validateId(value, field, pattern) {
  if (typeof value !== 'string') invalid(field);
  const id = value.trim();
  if (!pattern.test(id)) invalid(field);
  return id;
}

export function validateTenantId(value) {
  return validateId(value, 'tenantId', /^[a-z0-9][a-z0-9_-]{1,31}$/);
}

export function validateWorkflowId(value) {
  return validateId(value, 'workflowId', /^[a-z0-9][a-z0-9_-]{1,63}$/);
}

export function validateNodeId(value) {
  return validateId(value, 'nodeId', /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
}

export function validateWorkerId(value) {
  return validateId(value, 'workerId', /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/);
}

export function validateIdempotencyKey(value) {
  if (value == null) return null;
  return validateId(value, 'idempotencyKey', /^[A-Za-z0-9._:-]{1,64}$/);
}

export function validateMicros(value, field) {
  return validateIntInRange(value, field, 0, Number.MAX_SAFE_INTEGER);
}

export function validatePositiveMicros(value, field) {
  return validateIntInRange(value, field, 1, Number.MAX_SAFE_INTEGER);
}

export function validateIntInRange(value, field, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(field);
  return value;
}

export function validateNonEmptyString(value, field, max = 200) {
  if (typeof value !== 'string') invalid(field);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) invalid(field);
  return trimmed;
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function formatSeqId(prefix, n) {
  if (!ID_PREFIXES.includes(prefix)) invalid('prefix');
  validateIntInRange(n, 'n', 1, Number.MAX_SAFE_INTEGER);
  return prefix + '-' + String(n).padStart(6, '0');
}

export function parseSeqId(id, prefix) {
  if (typeof id !== 'string' || typeof prefix !== 'string' || !id.startsWith(prefix + '-')) invalid('id');
  const digits = id.slice(prefix.length + 1);
  if (!/^\d{6,}$/.test(digits)) invalid('id');
  return validateIntInRange(Number(digits), 'id', 1, Number.MAX_SAFE_INTEGER);
}
