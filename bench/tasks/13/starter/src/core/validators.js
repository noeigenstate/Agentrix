// Input validators for ids, money, integers and strings, and the sequential id format. Draft: nothing works yet.

export const ID_PREFIXES = [];

export function validateTenantId(value) {
  throw new Error('not implemented');
}

export function validateWorkflowId(value) {
  throw new Error('not implemented');
}

export function validateNodeId(value) {
  throw new Error('not implemented');
}

export function validateWorkerId(value) {
  throw new Error('not implemented');
}

export function validateIdempotencyKey(value) {
  throw new Error('not implemented');
}

export function validateMicros(value, field) {
  throw new Error('not implemented');
}

export function validatePositiveMicros(value, field) {
  throw new Error('not implemented');
}

export function validateIntInRange(value, field, min, max) {
  throw new Error('not implemented');
}

export function validateNonEmptyString(value, field, max = 200) {
  throw new Error('not implemented');
}

export function isPlainObject(value) {
  throw new Error('not implemented');
}

export function formatSeqId(prefix, n) {
  throw new Error('not implemented');
}

export function parseSeqId(id, prefix) {
  throw new Error('not implemented');
}
