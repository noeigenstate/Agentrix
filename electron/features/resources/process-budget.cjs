// Admits child processes while a share of memory and CPU stays free, and says when running work leaves less than that.
// It never touches work that already runs.
const { createMemoryReader, createCpuReader } = require('./system-readings.cjs');

const MB = 1024 ** 2;
// What one start is expected to take. A reading shows it only after a while, so the estimate is held meanwhile.
const MEMORY = { claude: 400 * MB, codex: 200 * MB, agy: 300 * MB, probe: 250 * MB, other: 200 * MB };
const CPU_CORES = 0.5, CPU_SHARE_LIMIT = 0.25;
const SETTLE_MS = 30000, OWNER_MS = 8000, LONE_MS = 60000, POLL_MS = 2000, FREE_IDLE_MS = 5000;
// Running background work is looked at this often. Pressure ends a little above the reserve, so it does not flicker.
const WATCH_MS = 10000, MARGIN = 0.02, TOLD_STEP = 5;
// With this many times the reserve free, a shortage is over at once.
const AMPLE = 3;
const LONE_START = '系统资源不足，已等待 60 秒，现在仍然启动。';

const interrupted = () => Object.assign(new Error('The start was interrupted while waiting for system resources.'), { code: 'interrupted' });
const percent = share => Math.max(0, Math.min(100, Math.round(share * 100)));

function createProcessBudget({ reserve = 0.1, readMemory = createMemoryReader(), readCpu = createCpuReader(),
  now = () => Date.now(), freeIdle = null, report = () => {}, onLoad = () => {} } = {}) {
  const queue = [], leases = new Set(), listeners = new Set();
  let closed = false, timer = null, checking = false, again = false, freeing = null;
  // pressure: the limit that is below the reserve now. strain: the last pressure, or start without room, and when it was seen.
  let pressure = null, strain = null, told = null;

  const runsBackground = () => [...leases].some(lease => !lease.owner);
  const settling = () => [...leases].filter(lease => now() - lease.startedAt < SETTLE_MS);

  function load() {
    const waiting = queue.filter(entry => entry.short && !entry.short.paced);
    // A busy processor alone is no news: background work runs below the owner's programs, and a test run fills it for a while.
    const short = waiting[0]?.short ?? (runsBackground() && pressure?.reason === 'memory' ? pressure : null);
    if (!short) return null;
    const count = test => waiting.filter(test).length;
    // A model probe belongs to neither.
    return { reason: short.reason, freePercent: short.freePercent, waiting: { roles: count(({ kind, owner }) => !owner && kind !== 'probe'),
      conversations: count(({ kind, owner }) => owner && kind !== 'probe') } };
  }
  function publish() {
    const next = load(), key = next && JSON.stringify([next.reason, Math.floor(next.freePercent / TOLD_STEP), next.waiting]);
    if (closed || key === told) return;
    told = key;
    try { onLoad(); } catch (error) { report(error); }
  }
  function changed() {
    for (const listener of listeners) { try { listener(); } catch (error) { report(error); } }
    publish();
  }

  // Null when a reading fails: a start then goes ahead as if there were no budget.
  async function read() {
    try {
      const [memory, cpu] = await Promise.all([readMemory(), readCpu()]);
      return [memory?.total, memory?.free, cpu?.free, cpu?.cores].every(Number.isFinite) ? { memory, cpu } : null;
    } catch { return null; }
  }

  // The tolerance is for binary fractions: exactly the reserve left is enough.
  const limits = ({ memory, cpu }) => [
    { name: 'memory', reason: 'memory', total: memory.total, free: memory.free },
    { name: 'commit', reason: 'memory', total: memory.commitTotal, free: memory.commitFree },
    { name: 'cpu', reason: 'cpu', total: 1, free: cpu.free + 1e-9 },
  ];
  const lack = ({ name, reason, total, free }) => ({ name, reason, freePercent: percent(free / total) });

  function shortage(kind, reading) {
    const held = settling(), share = Math.min(CPU_CORES / reading.cpu.cores, CPU_SHARE_LIMIT);
    const promised = held.reduce((sum, lease) => sum + MEMORY[lease.kind], 0);
    for (const limit of limits(reading)) {
      const [taken, wanted] = limit.name === 'cpu' ? [held.length * share, share] : [promised, MEMORY[kind]];
      const free = limit.free - taken;
      if (free - wanted < limit.total * reserve) return lack({ ...limit, free });
    }
    return null;
  }
  function notice(reading) {
    const low = reading && limits(reading).find(({ name, total, free }) => free < total * (name === pressure?.name ? reserve + MARGIN : reserve));
    pressure = low ? lack(low) : null;
    if (pressure) strain = { name: pressure.name, at: now() };
    else if (strain && reading) {
      const { total, free } = limits(reading).find(({ name }) => name === strain.name);
      if (free >= total * reserve * AMPLE || now() - strain.at >= SETTLE_MS && !settling().some(lease => !lease.owner)) strain = null;
    }
  }
  // The estimates were too low once, so for a while the next background start waits until the one before it shows in the readings.
  function oneByOne(entry, reading) {
    if (!strain || entry.owner || !settling().some(lease => !lease.owner)) return null;
    // It waits for its turn, not for room: no figure to tell, nothing to free.
    return { reason: limits(reading).find(({ name }) => name === strain.name).reason, freePercent: null, paced: true };
  }

  function leave(entry) {
    queue.splice(queue.indexOf(entry), 1);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.abort);
  }
  // short: what the start goes ahead without.
  function grant(entry, short) {
    leave(entry);
    if (short) strain = { name: short.name, at: now() };
    const lease = { kind: entry.kind, owner: entry.owner, startedAt: now() };
    leases.add(lease);
    entry.resolve(() => { if (leases.delete(lease)) { changed(); recheck(); } });
    changed();
  }
  function refuse(entry) { leave(entry); entry.reject(interrupted()); changed(); }

  // A conversation stays open until its owner is done with it. Only the other starts are sure to end and make room.
  const loneTooLong = entry => now() - entry.since >= LONE_MS && !runsBackground();

  // Starts from the front of the queue while there is room; answers what the first one left waiting lacks.
  async function admit() {
    const reading = await read();
    notice(reading);
    while (queue.length) {
      const [entry] = queue, short = reading && (shortage(entry.kind, reading) ?? oneByOne(entry, reading));
      if (short && !loneTooLong(entry)) return short;
      if (short) report(LONE_START);
      grant(entry, short);
    }
    return null;
  }
  async function idleFreed() {
    if (!freeIdle) return 0;
    // One call at a time, and one that hangs does not hold the queue.
    freeing ??= Promise.resolve().then(freeIdle).catch(() => 0).finally(() => { freeing = null; });
    let limit;
    try { return await Promise.race([freeing, new Promise(resolve => { limit = setTimeout(resolve, FREE_IDLE_MS, 0); })]); }
    finally { clearTimeout(limit); }
  }
  function tell(short) {
    let news = false;
    for (const [place, entry] of [...queue].entries()) {
      // Only the first in line lacks room or its turn; the others wait behind it.
      const why = place ? 'queue' : short.paced ? 'turn' : short.reason;
      if (entry.why !== why) {
        entry.why = why;
        try { entry.onReason?.({ why, at: now() }); } catch (error) { report(error); }
      }
      news ||= entry.short?.reason !== short.reason || entry.short.freePercent !== short.freePercent;
      entry.short = short;
      const kind = short.paced ? 'turn' : short.reason;
      if (entry.told.has(kind)) continue;
      entry.told.add(kind);
      try { entry.onWait?.({ reason: short.reason, freePercent: short.freePercent }); } catch (error) { report(error); }
    }
    if (news) changed();
  }
  async function check() {
    checking = true;
    do {
      again = false;
      let short = await admit();
      // An idle conversation holds memory but takes no processor time.
      const lacks = short?.paced ? pressure : short ?? pressure;
      if (!closed && lacks?.reason === 'memory' && await idleFreed() > 0) short = await admit();
      if (short) tell(short);
      publish();
    } while (again && queue.length);
    checking = false;
    arm();
  }
  function look() {
    clearTimeout(timer); timer = null;
    if (checking) again = true;
    else void check();
  }
  // The one timer: the next reading comes soon while a start waits, now and then while background work runs, and never at rest.
  function arm() {
    clearTimeout(timer); timer = null;
    if (checking) return;
    if (queue.length) timer = setTimeout(look, POLL_MS);
    else if (!closed && runsBackground()) { timer = setTimeout(look, WATCH_MS); timer.unref?.(); }
    else pressure = null;
  }
  const recheck = () => (queue.length ? look() : arm());

  return {
    // onWait: once for each shortage, for the one who waits. onReason: each change of what the start waits for, from its first real wait.
    acquire(kind, { owner = false, signal, onWait, onReason } = {}) {
      if (closed || signal?.aborted) return Promise.reject(interrupted());
      const { promise, resolve, reject } = Promise.withResolvers();
      const entry = { kind: Object.hasOwn(MEMORY, kind) ? kind : 'other', owner, signal, onWait, onReason, resolve, reject,
        since: now(), told: new Set(), why: null, short: null, timer: null };
      entry.abort = () => { refuse(entry); recheck(); };
      // A conversation its owner waits for goes ahead of the starts that run in the background.
      const background = owner ? queue.findIndex(waiting => !waiting.owner) : -1;
      queue.splice(background < 0 ? queue.length : background, 0, entry);
      signal?.addEventListener('abort', entry.abort, { once: true });
      if (owner) entry.timer = setTimeout(() => { grant(entry, entry.short); arm(); }, OWNER_MS);
      recheck();
      return promise;
    },
    state: () => ({ running: leases.size, waiting: queue.map(({ kind, owner, since, short }) =>
      ({ kind, owner, since, reason: short?.reason ?? null, freePercent: short?.freePercent ?? null })) }),
    load,
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setFreeIdle(fn) { freeIdle = fn; },
    close() {
      closed = true;
      for (const entry of [...queue]) refuse(entry);
      listeners.clear();
      arm();
    },
  };
}

module.exports = { createProcessBudget };
