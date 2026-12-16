import { fail } from '../core/errors.js';
import { hasOnlyKeys, isFiniteJsonValue, isIdentifier, isPlainObject } from '../core/validate.js';

const MAX_BATCH = 32;
const EVENT_KEYS = new Set(['id', 'type', 'key', 'payload']);
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const BOM = '﻿';

// Validates one event as accept and preview receive it; payload must be present, even when it is falsy.
export function readEvent(item) {
  if (!isPlainObject(item) || !hasOnlyKeys(item, EVENT_KEYS) || !Object.hasOwn(item, 'payload')) fail('BAD_INPUT');
  if (!isIdentifier(item.id) || !isIdentifier(item.type) || !isIdentifier(item.key)) fail('BAD_INPUT');
  if (!isFiniteJsonValue(item.payload)) fail('BAD_INPUT');
  return { id: item.id, type: item.type, key: item.key, payload: item.payload };
}

function parseJson(raw) {
  try {
    const text = UTF8.decode(raw);
    if (text.startsWith(BOM)) fail('BAD_JSON');
    return JSON.parse(text);
  } catch {
    return fail('BAD_JSON');
  }
}

export function decodeBatch(raw) {
  const parsed = parseJson(raw);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0 || items.length > MAX_BATCH) fail('BAD_INPUT');
  return items.map(readEvent);
}
