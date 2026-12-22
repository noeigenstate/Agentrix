const { readJson, writeJson } = require('../native-session/storage.cjs');
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const micros = value => Number.isFinite(value) && value >= 0 ? count(Math.round(value * 1e6)) : null;
function localDay(at) {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function snapshotOf(result) {
  const models = Object.values(result.modelUsage || {});
  const sum = field => models.length && models.every(model => count(model[field]) !== null)
    ? count(models.reduce((total, model) => total + model[field], 0)) : null;
  const windows = new Set(models.map(model => count(model.contextWindow)));
  return { input: sum('inputTokens'), cachedInput: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens'),
    output: sum('outputTokens'), reasoning: null, contextWindow: windows.size === 1 ? [...windows][0] : null,
    costUsdMicros: micros(result.total_cost_usd), costEstimated: true };
}
function validUsage(value) {
  return object(value) && value.version === 1 && object(value.days) && object(value.sessions) &&
    (value.unknownDays === undefined || Array.isArray(value.unknownDays) && value.unknownDays.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day))) &&
    Object.values(value.days).every(value => count(value) !== null) &&
    Object.values(value.sessions).every(value => object(value) && count(value.cost) !== null && Array.isArray(value.seen));
}
// Writes a file at most once a delay: the first change is written at once, later ones within the delay together when it
// ends. A failed write keeps the change for the next one; flush() writes what is waiting now, and so does the process's exit.
const waiting = new Set();
let exitHooked = false;
function registerExit(flush) {
  waiting.add(flush);
  if (!exitHooked) { exitHooked = true; process.on('exit', () => { for (const pending of [...waiting]) pending(); }); }
}
function batchedWrite(write, { delayMs = 1000, timers = globalThis, warn = () => {}, pending = waiting } = {}) {
  let timer = null, dirty = false;
  const save = () => {
    dirty = false;
    try { write(); return true; } catch (error) { dirty = true; warn(error); return false; }
  };
  const track = () => { if (pending === waiting) registerExit(flush); else pending.add(flush); };
  const syncWaiting = () => { if (dirty) track(); else pending.delete(flush); };
  function flush() {
    if (timer) { timers.clearTimeout(timer); timer = null; }
    if (dirty) save();
    syncWaiting();
  }
  const arm = () => {
    timer = timers.setTimeout(() => {
      timer = null;
      if (dirty && save()) arm();
      else syncWaiting();
    }, delayMs);
    timer?.unref?.();
    track();
  };
  return {
    change() {
      dirty = true;
      if (!timer) {
        if (save()) arm();
        else syncWaiting();
      }
    },
    flush,
  };
}
const SESSIONS = 5000;
function createUsage({ file, now = Date.now, warn = console.warn, timers, delayMs }) {
  const stored = readJson(file, { version: 1, days: {}, sessions: {}, unknownDays: [] }, { validate: validUsage });
  // Retired holds are ignored on read and disappear on the next spend write.
  const data = { version: 1, days: stored.days, sessions: stored.sessions, unknownDays: stored.unknownDays || [] };
  let sessionCount = Object.keys(data.sessions).length;
  const writer = batchedWrite(() => writeJson(file, data), { timers, delayMs,
    warn: error => warn(`Agentrix: the API usage ledger could not be saved (${error?.code || 'error'}); it is saved with the next change.`) });
  return {
    flush: writer.flush,
    record(sessionId, result, { replay = false, resume = false, rejected = false } = {}) {
      const snapshot = snapshotOf(result);
      if (replay || !sessionId) return { snapshot, deltaUsdMicros: null };
      if (rejected) return { snapshot: { ...snapshot, costUsdMicros: data.sessions[sessionId]?.cost ?? null }, deltaUsdMicros: 0 };
      if (snapshot.costUsdMicros === null) return { snapshot, deltaUsdMicros: null };
      const previous = data.sessions[sessionId];
      const resultId = result.uuid || (Number.isSafeInteger(result.result_index) ? `index:${result.result_index}` : null);
      if (resultId && previous?.seen.includes(resultId)) return { snapshot, deltaUsdMicros: 0 };
      // Zeroed failure totals are not a new accounting epoch.
      if (previous && result.is_error && snapshot.costUsdMicros === 0 && previous.cost > 0) return { snapshot, deltaUsdMicros: null };
      const baseline = previous?.cost ?? (resume ? null : 0);
      const regression = baseline !== null && snapshot.costUsdMicros < baseline;
      const delta = baseline === null ? null : regression ? snapshot.costUsdMicros : snapshot.costUsdMicros - baseline;
      const at = now(), epoch = (previous?.epoch || 0) + (regression ? 1 : 0), day = localDay(at);
      data.sessions[sessionId] = { cost: snapshot.costUsdMicros, epoch,
        seen: [...(previous?.seen || []), ...(resultId ? [resultId] : [])].slice(-256), at };
      if (!previous) sessionCount++;
      if (delta === null) {
        // An imported transcript anchors history without charging it locally.
        if (!data.unknownDays.includes(day)) data.unknownDays.push(day);
      } else data.days[day] = (data.days[day] || 0) + delta;
      const cutoff = localDay(at - 732 * 86400000);
      for (const date of Object.keys(data.days)) if (date < cutoff) delete data.days[date];
      if (sessionCount > SESSIONS) {
        data.sessions = Object.fromEntries(Object.entries(data.sessions).sort((a, b) => b[1].at - a[1].at).slice(0, SESSIONS));
        sessionCount = SESSIONS;
      }
      writer.change();
      return { snapshot, deltaUsdMicros: delta, usageRecordId: `${sessionId}:${epoch}:${resultId || snapshot.costUsdMicros}` };
    },
    summary() {
      const observed = Object.keys(data.sessions).length > 0;
      const today = localDay(now()), month = today.slice(0, 7);
      const spent = Object.entries(data.days).filter(([day]) => day.startsWith(month)).reduce((sum, [, value]) => sum + value, 0);
      return { month, apiRecords: observed, todayUsdMicros: !observed || data.unknownDays.includes(today) ? null : data.days[today] || 0,
        monthUsdMicros: !observed || data.unknownDays.some(day => day.startsWith(month)) ? null : spent, estimated: true };
    },
    baseline: id => data.sessions[id]?.cost ?? null,
  };
}
module.exports = { createUsage, snapshotOf, batchedWrite };
