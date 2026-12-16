export function createGuards(endpoints) {
  return new Map(endpoints.map((endpoint) => [
    endpoint, { endpoint, state: 'closed', limit: 2, failures: 0, retryAt: null, active: 0 },
  ]));
}

export function selectDue(hub, now) {
  const picked = [];
  const seen = new Set();
  for (const job of hub.state.jobs) {
    if (hub.active.size >= hub.options.maxInFlight) break;
    if (job.status !== 'pending') continue;
    // A busy or delayed head still owns its partition.
    const partition = `${job.endpoint}:${job.key}`;
    if (seen.has(partition)) continue;
    seen.add(partition);
    if (hub.active.has(job.id) || job.dueAt > now) continue;

    const guard = hub.guards.get(job.endpoint);
    if (guard.active >= guard.limit || guard.state === 'half-open') continue;
    if (guard.state === 'open') {
      if (guard.active || now < guard.retryAt) continue;
      guard.state = 'half-open';
    }
    guard.active += 1;
    hub.active.set(job.id, null);
    picked.push(job);
  }
  return picked;
}

export function updateGuard(guard, { retryable, action }, now) {
  // Results still arriving while open belong to the previous closed period.
  if (guard.state === 'open') return;
  if (retryable) {
    guard.failures = Math.min(3, guard.failures + 1);
    guard.limit = Math.max(1, Math.floor(guard.limit / 2));
    if (guard.failures === 3) Object.assign(guard, { state: 'open', limit: 1, retryAt: now + 1000 });
    return;
  }
  guard.failures = 0;
  if (guard.state === 'half-open') Object.assign(guard, { state: 'closed', retryAt: null });
  else if (action === 'delivered') guard.limit = Math.min(4, guard.limit + 1);
}

export function release(hub, job) {
  hub.active.delete(job.id);
  const guard = hub.guards.get(job.endpoint);
  guard.active -= 1;
  // Only a cancelled or uncommitted probe is still half-open here.
  if (guard.state === 'half-open') guard.state = 'open';
}

export function withAudit(state, jobs, at, action, ids) {
  const audit = state.audit.slice();
  let seq = state.nextAuditSeq;
  for (const id of ids) audit.push({ seq: seq++, at, action, id });
  return { ...state, jobs, audit, nextAuditSeq: seq };
}

export function countStates(jobs, active) {
  const counts = { accepted: new Set(jobs.map((job) => job.eventId)).size, pending: 0, sending: 0, delivered: 0, failed: 0 };
  for (const job of jobs) counts[active.has(job.id) ? 'sending' : job.status] += 1;
  return counts;
}
