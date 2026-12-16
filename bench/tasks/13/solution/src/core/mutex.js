import { validateIntInRange } from './validators.js';

export function createMutex() {
  const semaphore = createSemaphore(1);
  return {
    runExclusive: semaphore.run,
    isLocked: () => semaphore.available() === 0,
    pendingCount: semaphore.pendingCount,
  };
}

export function createSemaphore(limit) {
  let available = validateIntInRange(limit, 'limit', 1, 1024);
  const waiting = [];

  async function acquire() {
    if (available > 0) available--;
    else await new Promise(resolve => waiting.push(resolve));

    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Hand the permit directly to the oldest waiter so newcomers cannot take it.
      if (waiting.length) waiting.shift()();
      else available++;
    };
  }

  return {
    acquire,
    async run(fn) {
      const release = await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    available: () => available,
    pendingCount: () => waiting.length,
  };
}
