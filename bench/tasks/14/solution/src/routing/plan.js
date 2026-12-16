import { clone } from '../core/copy.js';
import { readEvent } from '../intake/decode.js';
import { matches, select } from './match.js';

function buildBody(payload, map) {
  if (map === null) return clone(payload);
  const body = {};
  for (const { name, steps, many } of map) {
    const values = select(payload, steps);
    body[name] = clone(many ? values : values.length > 0 ? values[0] : null);
  }
  return body;
}

// Each rule reads the original payload on its own; an endpoint keeps the body of its first matching rule.
export function planEvent(event, routes) {
  const checked = readEvent(event);
  const plan = [];
  const taken = new Set();
  for (const rule of routes) {
    if (taken.has(rule.to) || !matches(rule, checked)) continue;
    taken.add(rule.to);
    plan.push({ endpoint: rule.to, body: buildBody(checked.payload, rule.map) });
  }
  return plan;
}

export function createJob(event, endpoint, body, dueAt) {
  return {
    id: `${event.id}:${endpoint}`,
    eventId: event.id,
    type: event.type,
    key: event.key,
    endpoint,
    body,
    status: 'pending',
    attempts: 0,
    dueAt,
    reason: null,
    failedAt: null,
    replays: 0,
    quarantined: false,
  };
}
