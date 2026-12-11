// Ties what a run leaves behind to the life of its driver (the `node bench/run.cjs` process). A driver can be ended from
// outside without running any cleanup, for instance by a model's `taskkill /F /IM node.exe`; then its GUI lock and its
// Electron window must not outlive it, or the next run waits on the lock and an orphaned lead keeps working.
const fs = require('node:fs');
const path = require('node:path');

// The lock file scripts/gui-lock.mjs creates; its text is the holder's owner string and the time it was taken.
const GUI_LOCK = path.join(__dirname, '..', '..', '.test-output', 'gui-probe.lock');
const HOLDER = /^bench (\S+) pid (\d+) /;
const NOTE_FILE = 'driver-lost.json';

// Whether a process with this number runs. EPERM means it runs under another account.
function alive(pid, kill = process.kill) {
  try { kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// The owner string a run takes the GUI lock with: the run and the driver's process number.
const lockOwner = (runId, pid = process.pid) => 'bench ' + runId + ' pid ' + pid;

// A bench run's lock whose driver no longer runs is removed. Locks of other holders, of a bench run without a process
// number (older versions), or of a driver that runs are left to gui-lock.mjs's own rule. A reused process number keeps
// the lock until that rule (20 minutes untouched) removes it.
function releaseDeadLock(file = GUI_LOCK, isAlive = alive) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const holder = text.match(HOLDER);
  if (!holder || isAlive(Number(holder[2]))) return { held: text.trim() };
  try {
    if (fs.readFileSync(file, 'utf8') !== text) return { held: text.trim() };
    fs.unlinkSync(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { released: text.trim(), runId: holder[1], pid: Number(holder[2]) };
}

// What the app needs to watch its driver: the driver's process number and where to write the note when it is gone.
const driverEnv = (resultsDir, pid = process.pid) => ({ BENCH_DRIVER_PID: String(pid), BENCH_DRIVER_NOTE: path.join(resultsDir, NOTE_FILE) });

// In the app: once the driver is gone, writes the note and quits the way the driver's own close would, then exits if the
// quit has not finished within the grace period. Returns the stop function.
function watchDriver({ pid, note, quit, exit, isAlive = alive, every = 5000, grace = 30000, now = Date.now }) {
  const timer = setInterval(() => {
    if (isAlive(pid)) return;
    clearInterval(timer);
    const text = { driverPid: pid, lostAt: new Date(now()).toISOString(),
      reason: '对比驱动进程已不在（被外部结束，没有走到收尾），应用随之退出；这次运行没有结果' };
    try { if (note) fs.writeFileSync(note, JSON.stringify(text, null, 2)); } catch {}
    setTimeout(() => exit(1), grace).unref();
    quit();
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { GUI_LOCK, NOTE_FILE, alive, lockOwner, releaseDeadLock, driverEnv, watchDriver };
