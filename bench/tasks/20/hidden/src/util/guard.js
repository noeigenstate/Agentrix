import { invalid } from '../errors.js';

const NOTEBOOK_ID = /^[a-z][a-z0-9]{1,15}$/;

export function requireNotebookId(value) {
  if (typeof value !== 'string' || !NOTEBOOK_ID.test(value)) {
    throw invalid(`a notebook id is 2 to 16 small letters and digits, starting with a letter: ${value}`);
  }
  return value;
}

export function requireTime(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${name} must be a time in milliseconds`);
  return value;
}

export function requireCount(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function requireText(value, name, { min = 0, max }) {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw invalid(`${name} must be a text of ${min} to ${max} characters`);
  }
  return value;
}

export function requireObject(value, name, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${name} must be an object`);
  const extra = Object.keys(value).find(key => !allowed.includes(key));
  if (extra !== undefined) throw invalid(`${name} has no field ${extra}`);
  return value;
}
