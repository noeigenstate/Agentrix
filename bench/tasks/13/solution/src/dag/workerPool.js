import { systemTimers } from '../core/clock.js';
import { ValidationError } from '../core/errors.js';
import { isPlainObject, validateIntInRange, validateWorkerId } from '../core/validators.js';

async function invoke(handlers, task, signal) {
  const { handler, params, attempt, runId, nodeId, leaseId } = task;
  if (!Object.hasOwn(handlers, handler)) {
    return { error: { code: 'UNKNOWN_HANDLER', message: `Unknown handler: ${handler}`, retryable: false } };
  }
  try {
    const output = await handlers[handler](params, { signal, attempt, runId, nodeId, leaseId });
    return { output: output ?? null };
  } catch (err) {
    const code = typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code : 'HANDLER_ERROR';
    return { error: { code, message: String(err?.message ?? err).slice(0, 500), retryable: err?.retryable !== false } };
  }
}

async function execute({ client, handlers, workerId, timers }, { lease, task }, controller) {
  const { signal } = controller;
  if (signal.aborted) return;
  const credentials = { leaseId: task.leaseId, workerId, epoch: task.epoch };
  const interval = Math.max(1, Math.floor(lease.ttlMs / 3));
  const timeout = timers.setTimeout(() => controller.abort('timeout'), task.timeoutMs);
  let heartbeat = timers.setTimeout(beat, interval);
  let running = true;
  async function beat() {
    if (signal.aborted) return;
    heartbeat = timers.setTimeout(beat, interval);
    try {
      await client.heartbeat(credentials);
    } catch {
      if (running) controller.abort('lost');
    }
  }

  let result;
  try {
    // An uncooperative handler must not keep the lease or a pool slot after abort.
    const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    result = await Promise.race([aborted, invoke(handlers, task, signal)]);
  } finally {
    running = false;
    timers.clearTimeout(timeout);
    timers.clearTimeout(heartbeat);
  }
  if (signal.aborted) {
    if (signal.reason === 'stop') return;
    if (signal.reason === 'lost') return 'lost';
    result = { error: { code: 'TIMEOUT', message: 'Task timed out', retryable: true } };
  }
  try {
    if (result.error) {
      await client.fail({ ...credentials, error: result.error });
      return 'failed';
    }
    await client.complete({ ...credentials, output: result.output });
    return 'completed';
  } catch {
    return 'lost';
  }
}

export function createWorkerPool({ client, handlers, workerId, concurrency = 1, pollIntervalMs = 100, timers = systemTimers }) {
  workerId = validateWorkerId(workerId);
  validateIntInRange(concurrency, 'concurrency', 1, 64);
  validateIntInRange(pollIntervalMs, 'pollIntervalMs', 1, 60000);
  if (!isPlainObject(handlers) || Object.values(handlers).some(value => typeof value !== 'function')) {
    throw new ValidationError('Invalid handlers', { details: { field: 'handlers' } });
  }
  const worker = { client, handlers, workerId, timers };
  const active = new Map();
  const counts = { maxInFlight: 0, claimed: 0, completed: 0, failed: 0, lost: 0 };
  const stats = () => ({ inFlight: active.size, ...counts });
  let loop = null;
  let stopping = false;
  let wake = null;

  function launch(job) {
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => execute(worker, job, controller)).then(outcome => {
      if (outcome) counts[outcome]++;
      active.delete(controller);
    });
    active.set(controller, promise);
    counts.claimed++;
    counts.maxInFlight = Math.max(counts.maxInFlight, active.size);
  }

  async function pump(continuous) {
    try {
      while (!stopping) {
        if (active.size >= concurrency) {
          await Promise.race(active.values());
          continue;
        }
        const pending = active.size;
        let job;
        try {
          job = await client.claim({ workerId });
        } catch (err) {
          if (!continuous) throw err;
        }
        if (stopping === 'force' || (stopping && !job)) break;
        if (job) {
          launch(job);
        } else if (continuous) {
          await new Promise(resolve => {
            const handle = timers.setTimeout(resolve, pollIntervalMs);
            wake = () => { timers.clearTimeout(handle); resolve(); };
          });
          wake = null;
        } else if (!pending) {
          break;
        } else if (active.size === pending) {
          // A completion during claim may already have made new work ready.
          await Promise.race(active.values());
        }
      }
    } finally {
      await Promise.all(active.values());
    }
    return stats();
  }

  function run(continuous) {
    if (loop) return loop;
    stopping = false;
    loop = pump(continuous).finally(() => { loop = null; });
    return loop;
  }

  async function stop({ graceful = true } = {}) {
    stopping = graceful ? 'graceful' : 'force';
    wake?.();
    if (!graceful) for (const controller of active.keys()) controller.abort('stop');
    await loop;
    return stats();
  }

  return { runUntilIdle: () => run(false), start() { run(true); }, stop, stats };
}
