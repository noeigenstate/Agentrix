// Injectable clock and timers, and a manual clock that doubles as timers for tests. Draft: nothing works yet.

export const systemClock = {
  now() {
  throw new Error('not implemented');
  },
};

export const systemTimers = {
  setTimeout(fn, ms) {
  throw new Error('not implemented');
  },
  clearTimeout(handle) {
  throw new Error('not implemented');
  },
};

export function createManualClock(startMs = 0) {
  throw new Error('not implemented');
}
