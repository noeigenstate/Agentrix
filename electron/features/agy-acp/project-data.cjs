// The end of a removed project's agy profile (profile.cjs): nothing else can open its conversations, and it can hold gigabytes. This cannot
// be undone, so only the one folder named after the project's id goes, and only once the project has left the store and all it ran has ended.
const process = require('node:process');
// Whatever agy put there is a plain file here, *.asar included.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { agyProfileDir } = require('./profile.cjs');

// The two names this file makes beside a profile: `<name>.removing`, an empty file written before the project leaves the store, tells a later
// start what a crash cut short; `<name>.removed-<id>` is the profile itself, moved aside. The sweep takes no other name.
const MARKED = /^([0-9a-f]{32})\.(?:(removing)|removed-[0-9a-f-]{36})$/;
const SWEEP_DELAY_MS = 30_000;
// Windows moves no folder while a file in it is open, which one just closed can be a moment longer.
const MOVE_WAITS_MS = [0, 1000, 5000, 20_000];

const isFolder = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true;

// ended(project): settles once every process of the project has ended, and rejects when one did not. loaded: whether the store could be read.
function createProjectData({ dataDir, projects, ended, loaded = () => true, stopped = () => false, report = () => {}, disk = fs.promises, moveWaits = MOVE_WAITS_MS }) {
  const root = path.resolve(dataDir, 'agy', 'projects');
  // Profiles this run is removing, and those a role's agy runs in.
  const busy = new Set(), used = new Map();
  const at = name => path.join(root, name);
  const nameOf = id => typeof id === 'string' && id ? path.basename(agyProfileDir({ dataDir, projectId: id })) : null;
  const inStore = (name, leaving) => projects().some(project => project !== leaving && nameOf(project.id) === name);
  // Each folder below the data folder is looked at itself, so nothing is reached through a link.
  const isProfile = name => [path.dirname(root), root, at(name)].every(isFolder);

  // Whether removing the project deletes a folder. One that cannot be looked at, or that another entry shares, stays.
  function exists(project) {
    const name = project.kind === 'ssh' ? null : nameOf(project.id);
    try { return !!name && !inStore(name, project) && isProfile(name); } catch { return false; }
  }

  // Takes all it can, so one locked file keeps no more than itself. A link goes itself, never what it leads to.
  async function removeTree(file) {
    if (stopped()) throw new Error('The app is quitting.');
    if (!(await disk.lstat(file)).isDirectory()) return disk.unlink(file);
    let failure;
    for (const name of await disk.readdir(file)) await removeTree(path.join(file, name)).catch(error => { failure ??= error; });
    if (failure) throw failure;
    await disk.rmdir(file);
  }

  // The profile under its new name; nothing when there is none to delete, whose marker then goes, or when the app quits.
  async function moveAside(name) {
    let failure;
    for (const wait of moveWaits) {
      await delay(wait);
      if (stopped()) return;
      if (inStore(name) || !isProfile(name)) return void await disk.rm(at(`${name}.removing`), { force: true });
      const moved = at(`${name}.removed-${randomUUID()}`);
      try { await disk.rename(at(name), moved); return moved; } catch (error) { failure = error; }
    }
    throw failure;
  }

  // What fails here keeps its marked name, and a later start goes on with it.
  async function finish(name, gone) {
    busy.add(name);
    try {
      await gone;
      while (used.get(at(name))?.size) await Promise.all(used.get(at(name)));
      const moved = await moveAside(name);
      if (!moved) return;
      await disk.rm(at(`${name}.removing`), { force: true });
      await removeTree(moved);
    } catch (error) { if (!stopped()) report(error); }
    finally { busy.delete(name); }
  }

  // Before anything of the project is ended. Then either `removed`, once it is out of the store, or `keep`, which deletes nothing.
  function leave(project) {
    const name = nameOf(project.id), marker = at(`${name}.removing`), unmark = () => fs.rmSync(marker, { force: true });
    unmark();
    fs.writeFileSync(marker, '', { flag: 'wx', flush: true });
    busy.add(name);
    const gone = ended(project);
    gone.catch(() => {});
    return { removed: () => finish(name, gone), keep() { busy.delete(name); unmark(); } };
  }

  // Counts a role's agy as running in the profile until the returned function is called.
  function hold(profile) {
    const { promise, resolve } = Promise.withResolvers(), key = path.resolve(profile);
    const holders = used.get(key) ?? new Set();
    used.set(key, holders.add(promise));
    return () => { holders.delete(promise); resolve(); };
  }

  // Finishes what an earlier run marked. A project still in the store was never removed: its marker goes and its profile stays.
  async function sweep() {
    if (!loaded() || !isFolder(path.dirname(root)) || !isFolder(root)) return;
    for (const entry of await disk.readdir(root, { withFileTypes: true })) {
      const [, name, marker] = MARKED.exec(entry.name) ?? [];
      if (stopped()) return;
      if (!name || busy.has(name)) continue;
      if (marker) { if (entry.isFile()) await finish(name); }
      else if (entry.isDirectory()) await removeTree(at(entry.name)).catch(error => { if (!stopped()) report(error); });
    }
  }
  const startSweep = () => { setTimeout(() => sweep().catch(report), SWEEP_DELAY_MS).unref(); };

  return { exists, leave, hold, sweep, startSweep };
}

module.exports = { createProjectData };
