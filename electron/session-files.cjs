const fs = require('node:fs');
const { createHash, createHmac } = require('node:crypto');
const { tmpdir } = require('node:os');
const { OversizedLine } = require('./oversized-record.cjs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { transcriptWindow } = require('./transcript-window.cjs');

const ROLLOUT = /^rollout-.*\.jsonl$/;
function physicalDirectory(value) {
  try { return fs.realpathSync.native(value); } catch { return value; }
}
function directoryKey(value) {
  if (typeof value !== 'string' || !value) return null;
  const normal = process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '') : value;
  const resolved = path.resolve(normal);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
function sameDirectory(candidate, directory) {
  if (!directoryKey(candidate) || !directoryKey(directory)) return false;
  if (directoryKey(candidate) === directoryKey(directory)) return true;
  const identity = directoryKey(physicalDirectory(directory));
  // A local record must not initiate a connection to a foreign UNC host.
  if (process.platform === 'win32' && /^\\\\/.test(directoryKey(candidate)) && !/^\\\\/.test(identity)) return false;
  return directoryKey(physicalDirectory(candidate)) === identity;
}
function expandShortPath(value) {
  if (process.platform !== 'win32' || !/(?:^|[\\/])[^\\/]*~\d[^\\/]*(?:[\\/]|$)/.test(value)) return value;
  const resolved = physicalDirectory(value), root = path.parse(value).root;
  // Keep mapped/subst drive spelling rather than turning it into a UNC/root alias.
  const relative = path.relative(physicalDirectory(root), resolved);
  return path.isAbsolute(relative) || relative.startsWith('..') ? value : path.join(root, relative);
}
// Without a watcher every file is looked at again this often. With one, only the files it reports are;
// a walk of the folder names and a rarer full walk remain as a safety net for events that never arrive
// (some network folders).
const WALK_INTERVAL = 2000, NAMES_INTERVAL = 10000, WATCHED_WALK_INTERVAL = 5 * 60000, IDLE_CLOSE = 60000, META_LIMIT = 5000;

async function* records(filename, { historyWindow = false } = {}) {
  const window = historyWindow ? transcriptWindow((await fsp.stat(filename)).size) : { offset: 0, skipping: false };
  // Start one byte early when seeking so a preceding newline ends the skipped prefix instead of dropping the first whole record.
  const start = window.offset > 0 ? window.offset - 1 : 0;
  let buffer = Buffer.alloc(0); let skipping = window.skipping, oversized = null;
  for await (const chunk of fs.createReadStream(filename, { start, highWaterMark: 64 * 1024 })) {
    buffer = Buffer.concat([buffer, chunk]);
    let index;
    while ((index = buffer.indexOf(10)) >= 0) {
      const line = buffer.subarray(0, index);
      buffer = buffer.subarray(index + 1);
      // An oversized line ends here: a generated picture's record is rebuilt from its two ends.
      const long = oversized ?? (!skipping && line.length > 1024 * 1024 ? new OversizedLine(Buffer.alloc(0)) : null);
      if (long) { long.add(line); const record = long.record(); if (record) yield record; }
      else if (!skipping) { try { yield JSON.parse(line.toString('utf8')); } catch { } }
      skipping = false; oversized = null;
    }
    if (buffer.length > 1024 * 1024) {
      if (oversized) oversized.add(buffer); else if (!skipping) oversized = new OversizedLine(buffer);
      buffer = Buffer.alloc(0); skipping = true;
    }
  }
  if (buffer.length && !skipping) { try { yield JSON.parse(buffer.toString('utf8')); } catch { } }
}

// libuv can abort on Windows 8.3 aliases. Resolve only the OS watch path, keeping caller-visible paths intact.
function nativeWatchPath(filename) {
  try { return fs.realpathSync.native(filename); } catch { return filename; }
}

// Codex keeps every conversation as sessions/<year>/<month>/<day>/rollout-*.jsonl, thousands of files
// after a few months. Each terminal needs their modification times to find its own conversation, so one
// listing per sessions folder is shared by all terminals and kept current by a directory watcher.
class SessionFiles {
  constructor(directory, key) {
    this.directory = path.resolve(directory); this.key = key;
    this.files = new Map(); this.changed = new Set(); this.namesAt = 0; this.walkedAt = 0; this.missed = false;
  }
  watch() {
    if (this.watcher) return;
    // Node 24 watches a missing folder without an error and never reports anything from it. Until the folder
    // exists, every listing walks it; the first listing after it appears starts the watcher.
    if (!fs.existsSync(this.directory)) return;
    const watchDirectory = nativeWatchPath(this.directory);
    try {
      this.watcher = fs.watch(watchDirectory, { recursive: true, persistent: false }, (_type, name) => {
        // When the watched folder itself is deleted, Windows reports its own absolute path without end.
        // Stop watching at once; the next listing starts a new watcher if the folder is there again.
        // macOS reports only the folder's own name, once, and nothing for the files that went with it.
        const reported = String(name);
        const ownName = reported === path.basename(this.directory) || reported === path.basename(watchDirectory);
        if (name && (path.isAbsolute(reported) || ownName && !fs.existsSync(this.directory))) { this.unwatch(); this.missed = true; }
        else if (name) this.changed.add(path.join(this.directory, reported));
        // Linux reports an empty name once when the watched folder itself is deleted, and the watcher then
        // stays open on a folder that no longer exists.
        else { this.missed = true; if (!fs.existsSync(this.directory)) this.unwatch(); }
      });
      this.watcher.on('error', () => this.unwatch());
      // Changes made before the watcher started are unknown.
      this.missed = true;
    } catch { this.watcher = null; }
  }
  unwatch() { try { this.watcher?.close(); } catch { } this.watcher = null; }
  // full: read every file's modification time again. Otherwise only files not seen before are read.
  async walk(full) {
    const files = new Map();
    const visit = async (folder, depth) => {
      let entries; try { entries = await fsp.readdir(folder, { withFileTypes: true }); } catch { return; }
      await Promise.all(entries.map(async entry => {
        const filename = path.join(folder, entry.name);
        if (entry.isDirectory()) { if (depth < 8) await visit(filename, depth + 1); }
        else if (entry.isFile() && ROLLOUT.test(entry.name)) {
          const known = !full && this.files.get(filename);
          try { files.set(filename, known || { filename, name: entry.name, modified: (await fsp.stat(filename)).mtimeMs }); } catch { }
        }
      }));
    };
    await visit(this.directory, 0);
    this.files = files;
  }
  async update() {
    const changed = [...this.changed]; this.changed.clear();
    await Promise.all(changed.map(async filename => {
      const name = path.basename(filename);
      if (!ROLLOUT.test(name)) return;
      try {
        const stat = await fsp.stat(filename);
        if (stat.isFile()) this.files.set(filename, { filename, name, modified: stat.mtimeMs }); else this.files.delete(filename);
      } catch { this.files.delete(filename); }
    }));
  }
  async refresh(fresh) {
    if (fresh) await Promise.resolve();
    this.walkStarted = true;
    // Nothing asks once the last Codex session has closed; release the watcher then.
    clearTimeout(this.idle);
    this.idle = setTimeout(() => { this.unwatch(); if (listings.get(this.key) === this) listings.delete(this.key); }, IDLE_CLOSE);
    this.idle.unref?.();
    // A watched folder that is gone is not always reported (macOS drops the event now and then): its listing is stale.
    if (this.watcher && !fs.existsSync(this.directory)) { this.unwatch(); this.missed = true; }
    this.watch();
    const full = !this.walkedAt || this.missed || Date.now() - this.walkedAt >= (this.watcher ? WATCHED_WALK_INTERVAL : WALK_INTERVAL);
    if (fresh || full || Date.now() - this.namesAt >= NAMES_INTERVAL) {
      if (full) { this.missed = false; this.changed.clear(); }
      await this.walk(full);
      this.namesAt = Date.now(); if (full) this.walkedAt = this.namesAt;
    }
    if (this.changed.size) await this.update();
    return [...this.files.values()];
  }
  // Share cached reads; fresh lookups share an unstarted fresh walk or one follow-up walk.
  list(fresh = false) {
    if (this.pending) {
      if (!fresh || this.pendingFresh && !this.walkStarted) return this.pending;
      return this.nextFresh ??= this.pending.then(() => { this.nextFresh = null; return this.list(true); });
    }
    this.pendingFresh = fresh; this.walkStarted = false;
    const pending = this.pending = this.refresh(fresh).finally(() => {
      if (this.pending === pending) this.pending = null;
    });
    return pending;
  }
}

const listings = new Map();
// At quit: every sessions folder watcher closes and no idle timer is left.
function disposeAll() {
  for (const listing of listings.values()) { clearTimeout(listing.idle); listing.unwatch(); }
  listings.clear();
}
// Every rollout file under a sessions folder as { filename, name, modified }, in no particular order.
function rolloutFiles(directory, fresh = false) {
  const key = directoryKey(directory) || directory;
  let listing = listings.get(key);
  if (!listing) listings.set(key, listing = new SessionFiles(directory, key));
  return listing.list(fresh);
}

// A rollout file opens with its session_meta record, which never changes, so it is read once per file.
// Gives { id, cwd, source }, or null when the file does not start with one (or is still empty).
const metas = new Map(), metaPending = new Map();
function sessionMeta(filename) {
  if (metas.has(filename)) return Promise.resolve(metas.get(filename));
  if (metaPending.has(filename)) return metaPending.get(filename);
  const task = (async () => {
    for await (const { type, payload } of records(filename)) {
      const meta = type === 'session_meta' && payload ? { id: payload.id, cwd: payload.cwd, source: payload.source } : null;
      if (metas.size >= META_LIMIT) metas.delete(metas.keys().next().value);
      metas.set(filename, meta);
      return meta;
    }
    return null;
  })().finally(() => metaPending.delete(filename));
  metaPending.set(filename, task);
  return task;
}

// A transcript name is a capability only within its trusted CLI root. Resolve links before opening it;
// a supplied handle must still identify that same contained file (including during a tail reset).
async function containedFile(directory, filename, { file = null, exact = false, directoryOnly = false } = {}) {
  if (!directory || !filename) return null;
  const relative = path.relative(path.resolve(directory), path.resolve(filename));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  try {
    const [root, resolved] = await Promise.all([fsp.realpath(directory), fsp.realpath(filename)]);
    const inside = path.relative(root, resolved);
    if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return null;
    if (exact && path.relative(path.join(root, relative), resolved)) return null;
    const stat = await fsp.stat(resolved, { bigint: true });
    if (directoryOnly ? !stat.isDirectory() : !stat.isFile()) return null;
    if (file) {
      const opened = await file.stat({ bigint: true });
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) return null;
    }
    // Keep the trusted root's spelling so later handle checks do not mix an alias with its realpath.
    return path.resolve(filename);
  } catch { return null; }
}

// Identity comes from one bounded first record, read from the already verified handle.
async function sessionHeader(file) {
  const buffer = Buffer.alloc(64 * 1024), { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
  const end = buffer.subarray(0, bytesRead).indexOf(10);
  if (end < 0) return null;
  try { return JSON.parse(buffer.subarray(0, end).toString('utf8')); } catch { return null; }
}

// Dispatch workers are exec sessions, so interactive-session discovery deliberately cannot find them.
async function findRolloutSession(directory, id, cwd) {
  if (typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id) || !path.isAbsolute(cwd || '')) return null;
  let found = null;
  // A fast worker can end before its file's watcher event arrives. Final snapshots need current names.
  for (const item of await rolloutFiles(directory, true)) {
    if (!item.name.includes(id)) continue;
    const filename = await containedFile(directory, item.filename);
    if (!filename) continue;
    let file;
    try {
      file = await fsp.open(filename, 'r');
      if (!await containedFile(directory, filename, { file })) continue;
      const record = await sessionHeader(file), meta = record?.type === 'session_meta' && record.payload;
      if (meta?.id === id && typeof meta.cwd === 'string' && path.isAbsolute(meta.cwd) && sameDirectory(meta.cwd, cwd)) {
        if (found && found !== filename) return null;
        found = filename;
      }
    } catch { /* A disappearing or partial rollout is retried on the next poll. */ }
    finally { await file?.close(); }
  }
  return found;
}

function isOwnedDirectory(stat, uid, forbiddenMode) {
  return stat.isDirectory() && (uid === undefined || stat.uid === uid) && !(stat.mode & forbiddenMode);
}

// The private folder of a project's role receipts outside Git, in the shared temporary folder: each level is this user's own real
// folder that only they can open. A level this user owns whose mode was widened (a folder made by hand or by another tool, with
// the umask's group bits) is narrowed back to 0700, since only its owner could have widened it; a level of another user, or a
// link, is refused.
function standaloneDirectory(cwd, levels, { create = false, files = fs, temporary = tmpdir(), platform = process.platform, uid = process.getuid?.(), label = 'receipt' } = {}) {
  const key = createHmac('sha256', 'agentrix-detached-directory').update(files.realpathSync(cwd)).digest('hex');
  const root = files.realpathSync(temporary), owner = uid ?? files.statSync(root).uid, forbidden = platform === 'win32' ? 0 : 0o077;
  const names = [platform === 'win32' ? 'agentrix-dispatch' : `agentrix-dispatch-${owner}`, key, ...levels];
  let folder = root;
  for (const name of names) {
    folder = path.join(folder, name);
    if (create) { try { files.mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
    let stat = files.lstatSync(folder, { throwIfNoEntry: false });
    if (!stat) break;
    if (isOwnedDirectory(stat, owner, 0) && !isOwnedDirectory(stat, owner, forbidden)) {
      try { files.chmodSync(folder, 0o700); stat = files.lstatSync(folder); } catch { /* Refused below. */ }
    }
    if (!isOwnedDirectory(stat, owner, forbidden)) throw new Error(`Unsafe standalone ${label} directory: ${folder}`);
  }
  return path.join(root, ...names);
}

function standaloneTeamDirectory(scopeRoot, options = {}) {
  return standaloneDirectory(scopeRoot, [], { ...options, label: 'team' });
}

function standaloneReceiptDirectory(cwd, options = {}) {
  return standaloneDirectory(cwd, ['detached'], { ...options, label: 'receipt' });
}

// The private folder of a local project in the app's data folder, named by the project's id (bootstrap-file.cjs createTeamFolders makes it).
function privateTeamDirectory(dataDir, projectId) {
  return path.join(dataDir, 'role-inbox', createHash('sha256').update(projectId).digest('hex').slice(0, 32));
}

module.exports = { disposeAll, standaloneTeamDirectory, standaloneReceiptDirectory, privateTeamDirectory, SessionFiles, records, rolloutFiles, sessionMeta, nativeWatchPath, containedFile, sessionHeader, findRolloutSession,
  physicalDirectory, sameDirectory, expandShortPath, isOwnedDirectory };
