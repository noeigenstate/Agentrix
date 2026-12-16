// Server-sent event streams with Last-Event-ID replay. Draft: nothing works yet.
import { systemTimers } from '../core/clock.js';

export function parseLastEventId(headerValue, queryValue) {
  throw new Error('not implemented');
}

export function formatSseEvent(event) {
  throw new Error('not implemented');
}

export function createSseHub({ eventBus, timers = systemTimers, heartbeatMs = 15000 }) {
  throw new Error('not implemented');
}
