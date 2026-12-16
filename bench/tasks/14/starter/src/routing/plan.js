import { fail } from '../core/errors.js';
import { clone } from '../core/copy.js';
import { matches } from './match.js';

export function createJob(event, endpoint, dueAt) {
  return {
    id: `${event.id}:${endpoint}`,
    eventId: event.id,
    type: event.type,
    key: event.key,
    endpoint,
    body: clone(event.payload || {}),
    status: 'pending',
    attempts: 0,
    dueAt,
    reason: null,
    failedAt: null,
  };
}

export function planEvent(event, routes, now) {
  const endpoints = [];
  for (const rule of routes) {
    if (matches(rule, event) && !endpoints.includes(rule.to)) endpoints.push(rule.to);
  }
  if (endpoints.length === 0) fail('NO_ROUTE');
  return endpoints.map((endpoint) => createJob(event, endpoint, now));
}
