// Domain events stored with each commit, and live fan-out to subscribers. Draft: nothing works yet.

export const EVENT_TYPES = [];

export function appendEvent(draft, ctx, { tenantId, type, runId = null, nodeId = null, data = {} }) {
  throw new Error('not implemented');
}

export function createEventBus(engine) {
  throw new Error('not implemented');
}
