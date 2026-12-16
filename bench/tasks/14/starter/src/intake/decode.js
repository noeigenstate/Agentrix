import { fail } from '../core/errors.js';

const MAX_BATCH = 32;

export function decodeEvents(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    fail('BAD_JSON');
  }
  const events = Array.isArray(parsed) ? parsed : [parsed];
  if (events.length === 0 || events.length > MAX_BATCH) fail('BAD_INPUT');
  return events;
}
