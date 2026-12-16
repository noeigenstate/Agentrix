export function isRetryable(status) {
  return status === 408 || status === 429 || status >= 500;
}

export function backoffMs(attempts) {
  return 100 * 2 ** (attempts - 1);
}

function retryLater(job, reason, now) {
  Object.assign(job, { status: 'pending', reason, dueAt: now + backoffMs(job.attempts), failedAt: null });
}

function failNow(job, reason, now) {
  Object.assign(job, { status: 'failed', reason, dueAt: null, failedAt: now });
}

export function applyOutcome(job, outcome, now, maxRetries) {
  job.attempts += 1;
  if (outcome.status === undefined) {
    retryLater(job, outcome.reason, now);
    return;
  }
  if (outcome.status >= 200 && outcome.status < 300) {
    Object.assign(job, { status: 'delivered', reason: null, dueAt: null, failedAt: null });
    return;
  }
  const reason = `HTTP_${outcome.status}`;
  if (isRetryable(outcome.status) && job.attempts <= maxRetries) retryLater(job, reason, now);
  else failNow(job, reason, now);
}
