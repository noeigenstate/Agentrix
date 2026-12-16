import { ValidationError } from '../core/errors.js';
import { isPlainObject, validateIntInRange } from '../core/validators.js';

export const EVENT_TYPES = Object.freeze([
  'tenant.created', 'token.issued', 'token.revoked', 'billing.topup', 'billing.hold', 'billing.settle',
  'billing.reversal', 'workflow.created', 'run.created', 'run.succeeded', 'run.failed', 'run.cancelled',
  'node.ready', 'node.leased', 'node.succeeded', 'node.retry_scheduled', 'node.dead_lettered',
  'node.lease_expired', 'node.skipped', 'node.cancelled', 'dlq.replayed',
]);

export function appendEvent(draft, ctx, { tenantId, type, runId = null, nodeId = null, data = {} }) {
  if (!EVENT_TYPES.includes(type)) throw new ValidationError('Invalid event type', { details: { field: 'type' } });
  if (!isPlainObject(data)) throw new ValidationError('Expected event data object', { details: { field: 'data' } });
  const event = {
    eventId: draft.events.lastEventId + 1,
    lsn: ctx.lsn,
    at: ctx.at,
    tenantId,
    type,
    runId,
    nodeId,
    data: structuredClone(data),
  };
  draft.events.lastEventId = event.eventId;
  draft.events.items.push(event);
  return structuredClone(event);
}

function matches(event, { tenantId, runId }) {
  return (tenantId === null || event.tenantId === tenantId) && (runId === null || event.runId === runId);
}

export function createEventBus(engine) {
  const subscribers = new Set();
  engine.onCommit(({ lsn }) => {
    if (!subscribers.size) return;
    engine.read(({ events: { items } }) => {
      // Only the suffix bearing this commit's LSN is new, even after recovery.
      let start = items.length;
      while (start > 0 && items[start - 1].lsn === lsn) start--;
      for (let i = start; i < items.length; i++) {
        const event = items[i];
        for (const subscriber of [...subscribers]) {
          if (!matches(event, subscriber)) continue;
          try {
            subscriber.listener(structuredClone(event));
          } catch {
            // Keep delivering to other subscribers and subsequent events.
          }
        }
      }
    });
  });

  return {
    subscribe({ tenantId = null, runId = null } = {}, listener) {
      const subscriber = { tenantId, runId, listener };
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
    list({ tenantId = null, runId = null, afterEventId = 0, limit = 1000 } = {}) {
      validateIntInRange(afterEventId, 'afterEventId', 0, Number.MAX_SAFE_INTEGER);
      validateIntInRange(limit, 'limit', 1, 100000);
      const filter = { tenantId, runId };
      return engine.read(({ events: { items } }) => {
        const result = [];
        // Event IDs are contiguous and start at 1.
        for (let i = afterEventId; i < items.length && result.length < limit; i++) {
          if (matches(items[i], filter)) result.push(items[i]);
        }
        return result;
      });
    },
    lastEventId: () => engine.read(state => state.events.lastEventId),
  };
}
