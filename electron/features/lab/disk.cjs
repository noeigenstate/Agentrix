const process = require('node:process');
// Lab data and dependency trees are physical files, including *.asar. Never use Electron's archive-aware fs here.
const disk = process.versions.electron ? require('original-fs') : require('node:fs');
const fs = disk.promises;
const path = require('node:path');
const REMOVE_OPTIONS = Object.freeze({ recursive: true, force: true, maxRetries: 8, retryDelay: 75 });

async function removePath(file) {
  try { await fs.rm(file, REMOVE_OPTIONS); }
  catch (error) { error.infrastructure = true; throw error; }
}

const contains = (root, file) => {
  const relative = path.relative(root, file);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
};

const SCAN_CONCURRENCY = 32;

// Total file bytes and newest mtime of a tree, with at most SCAN_CONCURRENCY file operations at once.
async function measure(file) {
  let bytes = 0, time = -Infinity;
  for (const queue = [file]; queue.length;) {
    await Promise.all(queue.splice(-SCAN_CONCURRENCY).map(async item => {
      const stat = await fs.lstat(item);
      if (stat.mtimeMs > time) time = stat.mtimeMs;
      if (!stat.isDirectory()) { bytes += stat.size; return; }
      for (const name of await fs.readdir(item)) queue.push(path.join(item, name));
    }));
  }
  return { bytes, time };
}

// Entries at source/category/key are indivisible (a Git mirror or a dependency hash). Never follow a cache link.
async function scanCache(root) {
  const entries = [];
  const collect = async (folder, depth) => {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < 2) await collect(file, depth + 1);
      else entries.push({ file, ...await measure(file) });
    }
  };
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('实验缓存目录无效。');
  await collect(root, 0);
  return entries;
}

// Lanes prune the shared cache at once. Callers arriving during a scan share the next one, which starts after
// their call and so sees their writes: at most two scans of a root run back to back.
const scans = new Map();
function sharedScan(root) {
  let state = scans.get(root);
  if (!state) scans.set(root, state = { current: null, next: null });
  if (state.next) return state.next;
  const run = () => (state.current = scanCache(root).finally(() => {
    state.current = null;
    if (!state.next) scans.delete(root);
  }));
  if (!state.current) return run();
  return state.next = state.current.catch(() => {}).then(() => { state.next = null; return run(); });
}

async function pruneCache(directory, { limitBytes = 5 * 1024 ** 3, inUse = [] } = {}) {
  const root = path.resolve(directory);
  let entries;
  try { entries = [...await sharedScan(root)]; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let bytes = entries.reduce((n, item) => n + item.bytes, 0);
  for (const entry of entries.sort((a, b) => a.time - b.time)) {
    if (bytes <= limitBytes) break;
    if (inUse.some(file => contains(path.resolve(file), entry.file) || contains(entry.file, path.resolve(file)))) continue;
    if (!contains(root, entry.file) || entry.file === root) throw new Error('实验缓存路径无效。');
    await removePath(entry.file); bytes -= entry.bytes;
  }
  if (bytes > limitBytes) throw Object.assign(new Error('实验缓存已达到 5 GB 上限。'), { infrastructure: true });
  return bytes;
}

module.exports = { fs, removePath, pruneCache, cloneMode: disk.constants.COPYFILE_FICLONE };
