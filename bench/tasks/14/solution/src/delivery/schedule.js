import { clone } from '../core/copy.js';
import { fail } from '../core/errors.js';
import { attempt } from './attempt.js';
import { release, selectDue, updateGuard, withAudit } from './queue.js';
import { applyOutcome } from './retry.js';
import { assertOpen } from './stop.js';

function toMessage(job) {
  const { id, eventId, type, key, endpoint, body } = job;
  return { id, eventId, type, key, endpoint, body: clone(body), attempt: job.attempts + 1 };
}

async function settle(hub, job, outcome, now) {
  try {
    const result = applyOutcome(job, outcome, now, hub.options);
    const jobs = hub.state.jobs.map((row) => row.id === job.id ? result.job : row);
    const next = withAudit(hub.state, jobs, now, result.action, [job.id]);
    await hub.store.commit(next);
    hub.state = next;
    updateGuard(hub.guards.get(job.endpoint), result, now);
  } finally {
    release(hub, job);
  }
}

function startRound(hub, signal, now) {
  const started = [];
  if (hub.closed || signal?.aborted) return started;
  for (const job of selectDue(hub, now)) {
    // An earlier synchronous send may have cancelled the rest of this round.
    if (signal?.aborted || hub.clock.now() >= hub.stopAt) {
      release(hub, job);
      continue;
    }
    const done = attempt(hub, toMessage(job), signal, (outcome) => {
      if (!outcome) return release(hub, job);
      return hub.enqueueCommit((at) => settle(hub, job, outcome, at));
    });
    started.push({ id: job.id, done });
  }
  return started;
}

async function waitForRound(started) {
  const results = await Promise.allSettled(started.map(({ done }) => done));
  if (results.some(({ status }) => status === 'rejected')) fail('STORAGE');
  return started.map(({ id }) => id);
}

export async function runRound(hub, options = {}) {
  assertOpen(hub);
  const { signal } = options;
  if (signal?.aborted) return [];
  // Only selection and launch run on the commit queue. Never wait for a send on it.
  const round = hub.enqueueCommit((now) => startRound(hub, signal, now)).then(waitForRound);
  hub.rounds.add(round);
  try {
    return await round;
  } finally {
    hub.rounds.delete(round);
  }
}
