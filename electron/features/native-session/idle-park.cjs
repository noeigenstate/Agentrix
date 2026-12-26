// Shared idle-park grace periods and sweep scheduler for local GUI lead sessions.
const IDLE_PARK_MS = Object.freeze({
  idle: 15 * 60 * 1000,
  startupRestored: 2 * 60 * 1000,
  sweep: 30 * 1000,
  recentUse: 60 * 1000,
});

function isParkCapableRuntime(runtime) {
  return typeof runtime?.parkable === 'function'
    && typeof runtime?.park === 'function'
    && typeof runtime?.wake === 'function';
}

function runtimeParkable(runtime) {
  if (!isParkCapableRuntime(runtime)) return false;
  try { return runtime.parkable()?.ok === true; }
  catch { return false; }
}

function hasHandoffDraft(handoff) {
  const draft = handoff?.draft;
  if (!draft) return false;
  return !!(draft.text || draft.images?.length || draft.undelivered?.length || draft.rooms?.length);
}

// One shared timer sweeps every park-capable session and stops completely once none remains.
function createIdleParker({
  entries, isCandidate, canPark, park, dueAt, now = Date.now, sweepMs = IDLE_PARK_MS.sweep,
}) {
  let timer = null, scheduledAt = Infinity, sweeping = false, closed = false;

  function stopTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
    scheduledAt = Infinity;
  }

  function nextWakeAt() {
    const currentNow = now();
    let earliest = Infinity;
    for (const [id, record] of entries()) {
      if (!isCandidate(id, record)) continue;
      const due = dueAt(record);
      if (due === null) continue;
      const target = due > currentNow ? due : currentNow + sweepMs;
      if (target < earliest) earliest = target;
    }
    return earliest;
  }

  function sync() {
    if (closed || sweeping) return;
    const target = nextWakeAt();
    if (!Number.isFinite(target)) { stopTimer(); return; }
    if (timer && scheduledAt === target) return;
    stopTimer();
    scheduledAt = target;
    timer = setTimeout(runSweep, Math.max(0, target - now()));
    timer.unref?.();
  }

  async function runSweep() {
    timer = null;
    scheduledAt = Infinity;
    if (closed || sweeping) return;
    sweeping = true;
    try {
      const currentNow = now();
      const ready = [];
      for (const [id, record] of [...entries()]) {
        if (!isCandidate(id, record)) continue;
        const due = dueAt(record);
        if (due === null || due > currentNow) continue;
        if (canPark(id, record)) ready.push([id, record]);
      }
      if (ready.length) await Promise.allSettled(ready.map(([id, record]) => park(id, record)));
    } finally {
      sweeping = false;
      if (!closed) sync();
    }
  }

  // Another process needs room now: free what the sweep would free once old enough, but nothing used a moment ago.
  async function freeNow() {
    if (closed) return 0;
    const usedBefore = now() - IDLE_PARK_MS.recentUse;
    const ready = [...entries()].filter(([id, record]) => dueAt(record) !== null && record.idleSince <= usedBefore && canPark(id, record));
    const results = await Promise.allSettled(ready.map(([id, record]) => park(id, record)));
    return results.filter(({ value }) => value === true).length;
  }

  function clear() {
    closed = true;
    stopTimer();
  }

  return { sync, freeNow, clear };
}

module.exports = { IDLE_PARK_MS, isParkCapableRuntime, runtimeParkable, hasHandoffDraft, createIdleParker };
