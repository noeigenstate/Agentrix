// Input validators for codes, dates, integers and strings. Each returns the value to keep or throws ValidationError.
import { ValidationError } from './errors.js';

const CODES = {
  sku: /^[A-Z0-9][A-Z0-9_-]{1,31}$/,
  warehouseId: /^[A-Z0-9][A-Z0-9_-]{1,15}$/,
  zone: /^[A-Z0-9]{1,8}$/,
  binCode: /^[A-Z0-9][A-Z0-9-]{1,23}$/,
  lotCode: /^[A-Z0-9][A-Z0-9._-]{1,31}$/,
};

function validateCode(field, value) {
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (!CODES[field].test(trimmed)) throw new ValidationError(`${field} "${trimmed}" is not valid`);
  return trimmed;
}

export const validateSku = value => validateCode('sku', value);
export const validateWarehouseId = value => validateCode('warehouseId', value);
export const validateZone = value => validateCode('zone', value);
export const validateBinCode = value => validateCode('binCode', value);
export const validateLotCode = value => validateCode('lotCode', value);

export function validateUtcDate(value, field = 'date') {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new ValidationError(`${field} must be a YYYY-MM-DD date`);
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new ValidationError(`${field} ${value} is not a real date`);
  }
  return value;
}

export function validatePositiveInt(value, field = 'value') {
  if (!Number.isSafeInteger(value) || value < 1) throw new ValidationError(`${field} must be a positive integer`);
  return value;
}

export function validateNonNegativeInt(value, field = 'value') {
  if (!Number.isSafeInteger(value) || value < 0) throw new ValidationError(`${field} must be a non-negative integer`);
  return value;
}

export function validateNonEmptyString(value, field = 'value', max = 200) {
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) throw new ValidationError(`${field} must be 1-${max} characters`);
  return trimmed;
}

export function todayUtc(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new ValidationError('now must be a valid Date');
  return date.toISOString().slice(0, 10);
}
