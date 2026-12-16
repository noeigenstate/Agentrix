import { fail } from '../core/errors.js';

export function assertOpen(hub) {
  if (hub.closed) fail('CLOSED');
}

export async function stopHub(hub) {
  hub.closed = true;
}
