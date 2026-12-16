import { validateIntInRange } from './validators.js';

export const systemClock = {
  now: () => Date.now(),
};

export const systemTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle),
};

export function createManualClock(startMs = 0) {
  let now = validateIntInRange(startMs, 'startMs', 0, Number.MAX_SAFE_INTEGER);
  let nextHandle = 1;
  const timers = new Map();

  function advance(ms) {
    validateIntInRange(ms, 'ms', 0, Number.MAX_SAFE_INTEGER);
    const target = now + ms;
    for (;;) {
      let next;
      // Map iteration preserves handle order when deadlines tie.
      for (const timer of timers.values()) {
        if (timer.dueAt <= target && (!next || timer.dueAt < next.dueAt)) next = timer;
      }
      if (!next) break;
      timers.delete(next.handle);
      now = next.dueAt;
      const { fn } = next;
      fn();
    }
    now = target;
    return now;
  }

  return {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const handle = nextHandle++;
      const delay = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
      timers.set(handle, { handle, dueAt: now + delay, fn });
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle);
    },
    advance,
    set(ms) {
      validateIntInRange(ms, 'ms', now, Number.MAX_SAFE_INTEGER);
      return advance(ms - now);
    },
    pendingTimers: () => timers.size,
  };
}
