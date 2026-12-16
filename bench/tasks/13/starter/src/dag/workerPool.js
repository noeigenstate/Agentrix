// Concurrent workers that claim, run, heartbeat and report node tasks. Draft: nothing works yet.
import { systemTimers } from '../core/clock.js';

export function createWorkerPool({ client, handlers, workerId, concurrency = 1, pollIntervalMs = 100, timers = systemTimers }) {
  throw new Error('not implemented');
}
