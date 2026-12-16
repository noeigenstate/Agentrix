function backoffMs(attempts, random) {
  const half = Math.min(800, 100 * 2 ** (attempts - 1)) / 2;
  return half + Math.floor(random() * (half + 1));
}

export function applyOutcome(job, { status, reason }, now, { maxRetries, random }) {
  const next = { ...job, attempts: job.attempts + 1, dueAt: null, failedAt: null };
  if (status >= 200 && status < 300) {
    next.status = 'delivered';
    next.reason = null;
    return { job: next, action: 'delivered', retryable: false };
  }

  next.reason = reason ?? `HTTP_${status}`;
  const retryable = reason !== undefined || status === 408 || status === 429 || (status >= 500 && status < 600);
  if (retryable && next.attempts <= maxRetries) {
    next.dueAt = now + backoffMs(next.attempts, random);
    return { job: next, action: 'retry', retryable };
  }
  next.status = 'failed';
  next.failedAt = now;
  next.quarantined = next.replays >= 2;
  return { job: next, action: next.quarantined ? 'quarantined' : 'dead', retryable };
}
