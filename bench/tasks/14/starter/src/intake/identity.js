import { fail } from '../core/errors.js';
import { isIdentifier, isPlainObject } from '../core/validate.js';

export function readEvent(item) {
  if (!isPlainObject(item)) fail('BAD_INPUT');
  if (!isIdentifier(item.id) || !isIdentifier(item.type) || !isIdentifier(item.key)) fail('BAD_INPUT');
  return { id: item.id, type: item.type, key: item.key, payload: item.payload };
}

export function assertFresh(events, jobs) {
  const seen = new Set(jobs.map((job) => job.eventId));
  for (const event of events) {
    if (seen.has(event.id)) fail('DUPLICATE');
    seen.add(event.id);
  }
}
