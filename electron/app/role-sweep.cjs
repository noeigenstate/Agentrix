const os = require('node:os');

const START_DELAY_MS = 60_000;
const IDLE_RETRY_MS = 60_000;
const MAX_IDLE_WAIT_MS = 3_600_000;
const CONTINUE_DELAY_MS = 5_000;
const SWEEP_INTERVAL_MS = 86_400_000;

function sessionsIdle(sessions) {
  if (!sessions) return true;
  for (const s of sessions.values()) {
    if (s.codexActivity === 'working' || s.nativeState === 'running'
      || s.completionWork?.reading || s.calls?.openDispatch?.()?.count > 0) return false;
  }
  return true;
}

// Schedules the desktop app's temp-folder role-artifact cleanup: once after startup when idle
// (or after one hour of waiting while busy), then once a day, stepping a round until below cap.
function createRoleSweep({
  sweep, sessions = null, isIdle = () => sessionsIdle(sessions), isQuitting = () => false,
  tempRoot = os.tmpdir(), env = process.env, enabled = !env.AGENTRIX_DATA_DIR,
  startDelayMs = START_DELAY_MS, retryDelayMs = IDLE_RETRY_MS, maxIdleWaitMs = MAX_IDLE_WAIT_MS,
  continueDelayMs = CONTINUE_DELAY_MS, intervalMs = SWEEP_INTERVAL_MS,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onRemoved,
}) {
  let timer = null, running = false, disposed = false, lastRoundAt = null, waitStartedAt = null, inRound = false;
  function schedule(delayMs) {
    if (disposed || !enabled || isQuitting()) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => { timer = null; return tick(); }, Math.max(0, delayMs));
    timer?.unref?.();
  }
  async function tick() {
    if (disposed || !enabled || isQuitting() || running) return;
    const current = now();
    if (!inRound && lastRoundAt !== null && current >= lastRoundAt && current - lastRoundAt < intervalMs) {
      schedule(intervalMs - (current - lastRoundAt));
      return;
    }
    let idle = false;
    try { idle = Boolean(isIdle()); } catch { idle = false; }
    if (idle) {
      waitStartedAt = null;
    } else {
      if (waitStartedAt === null || current < waitStartedAt) waitStartedAt = current;
      const remaining = maxIdleWaitMs - (current - waitStartedAt);
      if (remaining > 0) {
        schedule(Math.min(retryDelayMs, remaining));
        return;
      }
    }
    running = true;
    let more = false;
    try {
      more = Boolean(await sweep(tempRoot, { now: current, ...(onRemoved && { onRemoved }) }));
    } catch { /* Cleanup failures must never disturb the desktop app. */ }
    finally {
      running = false;
      if (more) {
        inRound = true;
        schedule(continueDelayMs);
      } else {
        inRound = false;
        waitStartedAt = null;
        lastRoundAt = now();
        schedule(intervalMs);
      }
    }
  }
  function start() {
    if (disposed || !enabled || isQuitting()) return;
    schedule(startDelayMs);
  }
  function dispose() {
    disposed = true;
    if (timer !== null) { clearTimer(timer); timer = null; }
  }
  return { start, dispose, runNow: tick };
}

function startRoleSweep({ app, ...options }) {
  const controller = createRoleSweep(options);
  app?.once?.('will-quit', () => controller.dispose());
  controller.start();
  return controller;
}

module.exports = {
  START_DELAY_MS, IDLE_RETRY_MS, MAX_IDLE_WAIT_MS, CONTINUE_DELAY_MS, SWEEP_INTERVAL_MS,
  sessionsIdle, createRoleSweep, startRoleSweep,
};
