// What the machine has free right now, read on demand without starting a process.
const os = require('node:os');

const QUICK_MS = 150, CONFIRM_MS = 850, BUSY_BELOW = 0.3;
const KB = 1024;

// Bytes: physical memory, plus the commit limit where Windows reports one.
function createMemoryReader({ platform = process.platform, totalmem = os.totalmem, freemem = os.freemem,
  systemMemory = () => process.getSystemMemoryInfo?.() } = {}) {
  return () => {
    const total = totalmem(), reading = { total, free: freemem() };
    // os.freemem is MemAvailable on Linux, so page cache already counts as free there.
    if (platform === 'linux') return reading;
    const info = systemMemory();
    if (platform === 'darwin' && info) {
      // macOS keeps file pages in memory until something needs the room.
      const free = (info.free + (info.fileBacked || 0) + (info.purgeable || 0)) * KB;
      return Number.isFinite(free) ? { total, free: Math.min(total, free) } : reading;
    }
    // Chromium reports the Windows commit limit (memory plus page file) as swap; it is never below physical memory.
    if (platform === 'win32' && info?.swapTotal * KB >= total && Number.isFinite(info.swapFree)) {
      return { ...reading, commitTotal: info.swapTotal * KB, commitFree: info.swapFree * KB };
    }
    return reading;
  };
}

// The free share of all cores over a window that starts now. A busy first look is confirmed over about a second,
// so a short spike does not read as a busy machine.
function createCpuReader({ cpus = os.cpus } = {}) {
  const sample = () => {
    const rows = cpus();
    return { cores: rows.length, idle: rows.reduce((sum, { times }) => sum + times.idle, 0),
      total: rows.reduce((sum, { times }) => sum + Object.values(times).reduce((a, b) => a + b, 0), 0) };
  };
  const since = start => {
    const end = sample();
    return end.total > start.total ? { free: (end.idle - start.idle) / (end.total - start.total), cores: end.cores } : null;
  };
  const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });
  return async () => {
    const start = sample();
    await pause(QUICK_MS);
    const quick = since(start);
    if (!quick || quick.free >= BUSY_BELOW) return quick;
    await pause(CONFIRM_MS);
    return since(start);
  };
}

module.exports = { createMemoryReader, createCpuReader };
