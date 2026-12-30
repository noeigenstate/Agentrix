// The installed Windows app that ends without having quit opens again by itself. A mark lies on the disk while it runs and goes as it quits; the watcher
// (`guard` in integration/process-job.cs) waits for the end of the process and opens the app again when the mark still stands.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { retryFileOperation } = require('../file-retry.cjs');

// What names an open Setup, and the app's own update (process-job.cjs).
const APP_GUID = '4c36fd9b-6339-55d3-a15f-1fe727e80e08';
const REOPENED_FLAG = '--reopened', MOST = 2, WITHIN_MS = 10 * 60_000;
// How often the mark is given the time while the app runs: its age tells the next start when the app ended, whatever ended it.
const ALIVE_MS = 5 * 60_000;
// What the watcher puts in place of the run: it has left the app closed, or Setup or an uninstaller has closed it.
const STAYED = 'stayed', SETUP = 'setup';

function readMark(file, report) {
  try { return { ...JSON.parse(fs.readFileSync(file, 'utf8')), at: fs.statSync(file).mtimeMs }; }
  catch (error) { if (error.code !== 'ENOENT') report(error); return null; }
}

// The watcher runs from a copy named by its content, as the one of an update does: the app's own must be free to be replaced. Windows keeps one that still runs.
async function copyHelper(helper, localAppData) {
  const program = await fs.promises.readFile(helper), folder = path.join(localAppData, 'agentrix-updater');
  const name = `watcher-${createHash('sha256').update(program).digest('hex').slice(0, 16)}.exe`, file = path.join(folder, name);
  await fs.promises.mkdir(folder, { recursive: true });
  if (await fs.promises.readFile(file).then(kept => kept.equals(program), () => false)) return file;
  await fs.promises.writeFile(file, program);
  const older = (await fs.promises.readdir(folder)).filter(other => /^watcher-.*\.exe$/i.test(other) && other !== name);
  await Promise.all(older.map(other => fs.promises.rm(path.join(folder, other), { force: true }).catch(() => {})));
  return file;
}

// env: a test profile keeps no mark and has no watcher unless AGENTRIX_TEST_REOPEN asks for them. attached: whether the app is in its process job, without which
// what it started could still run beside the new one. ended: whether the last start ended without a quit. closedAt: when, null if Setup
// or an uninstaller ended it, which is no accident. notice: what the owner is told of it, null for nothing.
// openAs: how the window opens when nobody asked for it (window-events.cjs), as one that was in front and without the focus.
function createAbnormalExit({ file, profile, installed, processJob, attached, guid = APP_GUID, program = process.execPath, args = [], argv = process.argv, env = process.env,
  localAppData = process.env.LOCALAPPDATA, startedAt = () => Math.floor(process.getCreationTime()), now = Date.now, setTimer = setInterval,
  report = error => console.error('Abnormal exit:', error) }) {
  const enabled = env.AGENTRIX_DATA_DIR ? env.AGENTRIX_TEST_REOPEN === '1' : installed;
  if (!enabled) return { enabled, ended: false, closedAt: null, notice: null, openAs: null, leave() {}, async watch() {} };
  // As it is before the app adds the system's proxy to it: the next start looks for that itself.
  const inherited = { ...env }, run = randomUUID(), last = readMark(file, report), ended = !!last?.run, byItself = ended && argv.includes(REOPENED_FLAG), time = now();
  const reopened = [...Array.isArray(last?.reopened) ? last.reopened : [], ...byItself ? [time] : []].filter(at => at > time - WITHIN_MS && at <= time).slice(-MOST);
  let open = true;
  const mark = value => writeFileAtomic(file, JSON.stringify(value));
  try { mark({ run, reopened }); } catch (error) { report(error); }
  setTimer(() => {
    if (open) try { fs.utimesSync(file, now() / 1000, now() / 1000); } catch (error) { report(error); }
  }, ALIVE_MS)?.unref?.();

  return {
    enabled, ended,
    closedAt: ended && last.run !== SETUP ? last.at : null,
    notice: ended && last.run === STAYED ? 'Kapelo 短时间内多次意外关闭，所以没有再自动打开。' : null,
    openAs: byItself ? { place: 'behind', front: true, maximized: false, fullScreen: false } : null,
    // The app closes for good, whoever wanted it. The times it opened by itself still count.
    leave() {
      if (!open) return;
      open = false;
      try { if (reopened.length) { mark({ reopened }); return; } } catch (error) { report(error); }
      try { retryFileOperation(() => fs.rmSync(file, { force: true })); } catch (error) { report(error); }
    },
    async watch() {
      if (!open || !attached || !processJob.helper) return;
      const notBefore = reopened.length < MOST ? 0 : reopened[0] + WITHIN_MS;
      try {
        await processJob.startOutside(await copyHelper(processJob.helper, localAppData),
          ['guard', String(process.pid), String(startedAt()), profile, guid, file, run, String(notBefore), program, ...args, REOPENED_FLAG], inherited);
      } catch (error) { report(error); }
    },
  };
}

module.exports = { createAbnormalExit, APP_GUID, REOPENED_FLAG };
