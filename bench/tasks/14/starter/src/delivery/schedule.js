import { clone } from '../core/copy.js';
import { attempt } from './attempt.js';
import { selectDue } from './queue.js';
import { applyOutcome } from './retry.js';
import { assertOpen } from './stop.js';

function toMessage(job) {
  const { id, eventId, type, key, endpoint, body } = job;
  return { id, eventId, type, key, endpoint, body: clone(body), attempt: job.attempts + 1 };
}

async function settle(hub, id, outcome) {
  hub.active -= 1;
  const base = hub.state;
  const job = base.jobs.find((row) => row.id === id);
  applyOutcome(job, outcome, hub.clock.now(), hub.options.maxRetries);
  await hub.store.write(base);
  hub.state = base;
}

export async function runRound(hub, { signal } = {}) {
  assertOpen(hub);
  const picked = selectDue(hub.state.jobs, hub.clock.now(), hub.options.maxInFlight - hub.active);
  if (picked.length === 0) return [];
  // Let earlier commits reach the disk before jobs are marked as sending.
  await hub.store.idle();
  for (const job of picked) {
    job.status = 'sending';
    hub.active += 1;
  }
  const timing = { clock: hub.clock, timeoutMs: hub.options.timeoutMs, signal };
  await Promise.all(picked.map((job) => attempt(hub.send, toMessage(job), timing, (outcome) => settle(hub, job.id, outcome))));
  return picked.map((job) => job.id);
}
