const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The private folders in the temp folder that hold a session's settings file (query.cjs privateSettings), some with routing headers.
// Each names the process that made it, so another Agentrix never takes a living session's folder; older ones name none.
const PREFIX = 'agx-claude-settings-', FILE = 'settings.json';
const NAME = /^agx-claude-settings-(?:(\d{1,10})-)?[A-Za-z0-9]{6}$/;
const OLD_MS = 2 * 24 * 60 * 60 * 1000, START_DELAY_MS = 60000, STEP = 20, STEP_PAUSE_MS = 100, BOOT_MARGIN_MS = 60000;
// This process's folders: true while the session runs, false for one that could not be removed at its end and is tried again at exit.
const own = new Map();
let watchingExit = false;

function removeOwn(directory) {
  try { fs.unlinkSync(path.join(directory, FILE)); } catch { }
  try { fs.rmdirSync(directory); } catch { }
  if (fs.existsSync(directory)) own.set(directory, false); else own.delete(directory);
}
function settingsFolder() {
  // The app can end without stopping its sessions one by one.
  if (!watchingExit) { watchingExit = true; process.once('exit', () => { for (const directory of [...own.keys()]) removeOwn(directory); }); }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `${PREFIX}${process.pid}-`));
  own.set(directory, true);
  return { file: path.join(directory, FILE), remove: () => removeOwn(directory) };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
// Removes one leftover folder and says whether it did. Every look is at the entry itself (lstat), and the folder goes with rmdir,
// which takes an empty one only, so nothing beside the settings file can be lost.
async function removeLeftover(directory, pid, { now, bootedAt, alive }) {
  const folder = await fs.promises.lstat(directory);
  if (!folder.isDirectory() || process.getuid && folder.uid !== process.getuid() || own.get(directory)) return false;
  const names = await fs.promises.readdir(directory), file = path.join(directory, FILE);
  if (names.some(name => name !== FILE)) return false;
  const settings = names.length ? await fs.promises.lstat(file) : null;
  if (settings && !settings.isFile()) return false;
  const at = Math.max(folder.mtimeMs, settings?.mtimeMs ?? 0);
  if (now - at <= OLD_MS) return false;
  // A living process keeps its folder whatever the clock says. One that names none may be in use unless it is from before the computer started.
  if (pid === null ? at >= bootedAt - BOOT_MARGIN_MS : pid === process.pid || alive(pid)) return false;
  if (settings) await fs.promises.unlink(file);
  await fs.promises.rmdir(directory);
  return true;
}
// Removes what sessions that ended without cleaning up left in `root`, a few folders at a time. Returns how many it removed.
async function sweepSettings({ root = os.tmpdir(), now = Date.now(), bootedAt = Date.now() - os.uptime() * 1000, alive = processAlive,
  pause = () => new Promise(resolve => setTimeout(resolve, STEP_PAUSE_MS).unref()), stopped = () => false } = {}) {
  const found = [];
  for await (const entry of await fs.promises.opendir(root)) {
    if (stopped()) return 0;
    const match = entry.isDirectory() && NAME.exec(entry.name);
    if (match) found.push([path.join(root, entry.name), match[1] ? Number(match[1]) : null]);
  }
  let removed = 0;
  for (const [index, [directory, pid]] of found.entries()) {
    if (index && index % STEP === 0) await pause();
    if (stopped()) break;
    if (await removeLeftover(directory, pid, { now, bootedAt, alive }).catch(() => false)) removed++;
  }
  return removed;
}
// One sweep a while after the app started. Returns what cancels it. Only the app itself calls this, never a role's process or a test.
function startSettingsSweep({ delayMs = START_DELAY_MS, setTimer = setTimeout, clearTimer = clearTimeout, ...options } = {}) {
  let ended = false;
  const timer = setTimer(() => sweepSettings({ ...options, stopped: () => ended }).catch(() => 0), delayMs);
  timer.unref?.();
  return () => { ended = true; clearTimer(timer); };
}

module.exports = { settingsFolder, sweepSettings, startSettingsSweep };
