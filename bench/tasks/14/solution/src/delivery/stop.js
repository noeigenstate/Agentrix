import { fail, RelayError } from '../core/errors.js';

export function assertOpen(hub) {
  if (hub.closed) fail('CLOSED');
}

export function stopHub(hub, graceMs) {
  if (hub.closing) return hub.closing;
  if (!Number.isInteger(graceMs) || graceMs < 0 || graceMs > 60000) {
    return Promise.reject(new RelayError('BAD_INPUT'));
  }
  hub.closed = true;
  hub.stopAt = hub.clock.now() + graceMs;
  let timer;
  hub.closing = Promise.allSettled([hub.commitTail, ...hub.rounds]).then(() => {
    if (timer !== undefined) hub.clock.clearTimeout(timer);
  });
  if (hub.active.size) {
    const cancelRemaining = () => {
      for (const cancel of hub.active.values()) cancel?.();
    };
    if (graceMs === 0) cancelRemaining();
    else timer = hub.clock.setTimeout(cancelRemaining, graceMs);
  }
  return hub.closing;
}
