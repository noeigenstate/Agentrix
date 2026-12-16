export function selectDue(jobs, now, free) {
  return jobs.filter((job) => job.status === 'pending' && job.dueAt <= now).slice(0, Math.max(free, 0));
}

export function countStates(jobs) {
  const counts = { accepted: new Set(jobs.map((job) => job.eventId)).size, pending: 0, sending: 0, delivered: 0, failed: 0 };
  for (const job of jobs) counts[job.status] += 1;
  return counts;
}
