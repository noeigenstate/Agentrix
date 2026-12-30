const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { fileClipboard } = require('./file-clipboard.cjs');
const { ClipboardWrites } = require('./clipboard-writes.cjs');
const { inWords, namesStream, NOT_FOUND } = require('./project-files.cjs');

const TRANSFER_LIMITS = Object.freeze({
  maxSelections: 2000, maxFiles: 5000, maxDepth: 64,
  maxSingleFileBytes: 512 * 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 * 1024, maxClipboardBytes: 512 * 1024 * 1024,
});
const CHUNK_BYTES = 256 * 1024;
const TOO_MANY = '待传输的文件数量超过上限。';
const UNSUPPORTED = '无法传输符号链接或非常规文件。';
const BAD_LISTING = '远程目录列表异常，已停止下载。';
const BUSY = '正在处理文件，请稍后再试。';

function inside(root, filename) { const relative = path.relative(root, filename); return !relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); }
function cleanRelative(value, root = false) {
  if (typeof value !== 'string' || value.length > 4096 || /[\0-\x1f]/.test(value) || namesStream(value)
    || path.win32.isAbsolute(value) || value.startsWith('/') || value.split(/[\\/]/).includes('..')) {
    throw new Error('无效的项目文件路径。');
  }
  const normalized = value.split(/[\\/]/).filter(part => part && part !== '.').join('/');
  if (!root && !normalized) throw new Error('无效的项目文件路径。');
  return normalized;
}
// server: the name is for a server's disk and not for one of this computer.
function cleanName(name, server = false) {
  if (typeof name !== 'string' || !name || name.length > 255 || !server && namesStream(name) || /[\x00-\x1f<>"/\\|?*]/.test(name)
    || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error('文件名不能包含路径分隔符或系统保留字符。');
  return name;
}
function selections(paths, allowRoot = true) {
  if (!Array.isArray(paths) || !paths.length || paths.length > TRANSFER_LIMITS.maxSelections) throw new Error('请选择要操作的文件。');
  return topLevelPaths(Array.from(paths, value => cleanRelative(value, allowRoot)));
}
function remoteSelections(paths, allowRoot = false) {
  // A backslash can be part of a Linux filename. Never turn it into a separator before checking the selection.
  return topLevelPaths(transferPaths(paths, value => remotePath(value, allowRoot)));
}
function topLevelPaths(paths) {
  const values = [...new Set(paths)];
  return values.filter(value => !values.some(parent => parent !== value && (!parent || value.startsWith(parent.replace(/\/$/, '') + '/'))));
}
function remotePath(value, allowRoot = false) {
  if (allowRoot && value === '') return value;
  if (typeof value !== 'string' || Buffer.byteLength(value) > 4096 || /[\x00-\x1f\x7f\\]/.test(value) || path.win32.isAbsolute(value)
    || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('无效的远程文件路径。');
  return value;
}
function localPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || /^[\\/]{2}[.?][\\/]/.test(value)
    || (process.platform === 'win32' && path.parse(value).root.length < 3) || value.split(/[\\/]/).includes('..')) throw new Error('无效的文件路径。');
  return path.resolve(value);
}
function transferPaths(values, validate) {
  if (!Array.isArray(values) || !values.length) throw new Error('请选择要操作的文件。');
  if (values.length > TRANSFER_LIMITS.maxSelections) throw new Error(TOO_MANY);
  return Array.from(values, value => validate(value));
}
function conflictMode(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('无效的运行选项。');
  const { conflict = 'ask' } = options;
  if (!['ask', 'rename', 'overwrite', 'skip'].includes(conflict)) throw new Error('无效的运行选项。');
  return conflict;
}
function checkOverwrite(existing, incoming, remote) {
  if (existing === 'link') throw new Error(remote ? '不能覆盖远程符号链接。' : UNSUPPORTED);
  if (existing === 'directory' && incoming === 'file') throw new Error('目标位置存在同名文件夹，无法用文件覆盖。');
  if (existing === 'file' && incoming === 'directory') throw new Error('目标位置存在同名文件，无法用文件夹覆盖。');
}
function checkConflicts(items, existing, { totalFiles, totalBytes }) {
  const conflicts = [];
  for (const { name, kind } of items) {
    if (existing.has(name)) conflicts.push({ name, existingKind: existing.get(name), incomingKind: kind });
    else existing.set(name, kind);
  }
  if (conflicts.length) return { status: 'conflict', conflicts, totalFiles, totalBytes };
}

function countFile(progress, size) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('远程文件信息无效。');
  if (++progress.totalFiles > TRANSFER_LIMITS.maxFiles) throw new Error(TOO_MANY);
  progress.totalBytes += size;
  if (progress.operation === 'copy' && progress.totalBytes > TRANSFER_LIMITS.maxClipboardBytes) throw new Error('复制的文件体积超过剪贴板上限。');
  if (size > TRANSFER_LIMITS.maxSingleFileBytes || progress.totalBytes > TRANSFER_LIMITS.maxTotalBytes) throw new Error('待传输的文件体积超过上限。');
}

async function scanItems(job, paths, scan) {
  const items = [];
  for (const source of paths) items.push(await scan(job, source));
  return items;
}

async function scanLocal(job, source, depth = 0) {
  job.check();
  if (depth > TRANSFER_LIMITS.maxDepth) throw new Error(TOO_MANY);
  const name = cleanName(path.basename(source));
  const info = await fs.lstat(source);
  if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error(UNSUPPORTED);
  if (!depth) source = await fs.realpath(source);
  if (info.isFile()) {
    countFile(job.progress, info.size);
    return { source, name, kind: 'file', size: info.size, dev: info.dev, ino: info.ino };
  }
  const children = [];
  for await (const entry of await fs.opendir(source)) {
    children.push(await scanLocal(job, path.join(source, cleanName(entry.name)), depth + 1));
  }
  return { source, name, kind: 'directory', children };
}

async function scanRemote(job, source, depth = 0) {
  if (depth > TRANSFER_LIMITS.maxDepth) throw new Error(TOO_MANY);
  const meta = await job.request('stat', { path: source });
  if (!meta || typeof meta !== 'object') throw new Error('远程文件信息无效。');
  if (meta.link || (meta.realPath !== undefined && meta.realPath !== (source || '.'))) throw new Error(UNSUPPORTED);
  const name = cleanName(path.posix.basename(source || job.remote().info.root));
  if (meta.file === true) {
    if (meta.revision !== undefined && (typeof meta.revision !== 'string' || !meta.revision)) throw new Error('远程文件信息无效。');
    countFile(job.progress, meta.size);
    return { source, name, kind: 'file', size: meta.size, revision: meta.revision, modifiedAt: meta.modifiedAt };
  }
  if (meta.directory !== true) throw new Error(UNSUPPORTED);
  const children = [];
  const seen = new Set();
  let offset = 0;
  do {
    const { entries, nextOffset } = await job.request('directory', { path: source, offset });
    if (!Array.isArray(entries) || (nextOffset !== null && (!entries.length || !Number.isSafeInteger(nextOffset) || nextOffset <= offset))) throw new Error(BAD_LISTING);
    for (const entry of entries) {
      if (entry.kind === 'link') throw new Error(UNSUPPORTED);
      const child = remotePath(path.posix.join(source, cleanName(entry.name)));
      if (entry.path !== child || seen.has(child)) throw new Error(BAD_LISTING);
      seen.add(child);
      children.push(await scanRemote(job, child, depth + 1));
    }
    offset = nextOffset;
  } while (offset !== null);
  return { source, name, kind: 'directory', children };
}

async function entryPath(project, relative, allowRoot = false) {
  const normalized = cleanRelative(relative, allowRoot);
  const root = await fs.realpath(project.path);
  if (!normalized) return root;
  const candidate = path.resolve(root, normalized);
  const parent = await fs.realpath(path.dirname(candidate));
  if (!inside(root, parent)) throw new Error('该文件位于项目目录之外。');
  return path.join(parent, path.basename(candidate));
}
async function directoryPath(project, relative = '') {
  const value = await fs.realpath(await entryPath(project, relative, true));
  if (!inside(await fs.realpath(project.path), value) || !(await fs.stat(value)).isDirectory()) throw new Error('请选择项目内的文件夹。');
  return value;
}
// Windows lets every user make a junction, but a symbolic link only with a privilege, and fs.cp makes the latter of both.
async function copyJunction(source, target) {
  if (process.platform !== 'win32' || !(await fs.lstat(source)).isSymbolicLink()) return false;
  const folder = await fs.readlink(source);
  if (!/^[a-z]:[\\/]/i.test(folder) || (await fs.stat(source).catch(() => null))?.isFile()) return false;
  await fs.symlink(folder, target, 'junction');
  return true;
}
async function unusedName(directory, name) {
  const extension = path.extname(name); const stem = name.slice(0, name.length - extension.length);
  for (let index = 0; index < 10000; index++) {
    const candidate = index ? `${stem} - 副本${index > 1 ? ` (${index})` : ''}${extension}` : name;
    try { await fs.lstat(path.join(directory, candidate)); } catch (error) { if (error.code === 'ENOENT') return candidate; throw error; }
  }
  throw new Error('同名文件过多，请先重命名。');
}

// Written into a remote download as its files go on the clipboard; a download without it was never committed.
const COMMITTED = '.agentrix-committed';

const remoteParent = relative => relative.slice(0, Math.max(0, relative.lastIndexOf('/')));

async function localRename(project, relative, name) {
  const source = await entryPath(project, relative);
  const target = path.join(path.dirname(source), name);
  const original = await fs.lstat(source, { bigint: true });
  let caseOnly = false;
  try {
    const existing = await fs.lstat(target, { bigint: true });
    // Case-insensitive filesystems (Windows NTFS, macOS APFS) resolve target to source; readdir rules out hard links.
    caseOnly = existing.ino === original.ino && existing.dev === original.dev
      && source.toLowerCase() === target.toLowerCase()
      && !(await fs.readdir(path.dirname(source))).includes(name);
    if (!caseOnly) throw new Error('已存在同名文件。');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { source, target, caseOnly };
}
async function checkRemoteRename(remote, relative, name) {
  const directory = remoteParent(relative), old = path.posix.basename(relative);
  const found = new Set((await remote.request('exists', { path: directory, names: [old, name] })).map(entry => entry.name));
  if (!found.has(old)) throw new Error(NOT_FOUND);
  if (!found.has(name)) return;
  // On a server that ignores capitals the new name finds the file itself: the server has the last word on that.
  const revision = file => remote.request('stat', { path: file }).then(stat => stat.revision, () => null);
  if (old.toLowerCase() !== name.toLowerCase() || await revision(relative) !== await revision(path.posix.join(directory, name))) throw new Error('已存在同名文件。');
}
// The Windows helper hands on the system's words, in its language and without a code: what stands at both places by now tells the reasons apart.
async function movedRefusal(error, source, target) {
  if (error.code) return error;
  const stands = file => fs.lstat(file).then(() => true, () => false);
  return Object.assign(error, { code: await stands(target) ? 'EEXIST' : await stands(source) ? 'EPERM' : 'ENOENT' });
}
async function checkPresent(project, remote, paths) {
  if (project.kind !== 'ssh') {
    for (const relative of paths) {
      try { await fs.lstat(await entryPath(project, relative)); }
      catch (error) { throw error.code === 'ENOENT' ? new Error(NOT_FOUND) : error; }
    }
    return;
  }
  for (const [directory, group] of Map.groupBy(paths, remoteParent)) {
    const found = await remote().request('exists', { path: directory, names: group.map(relative => path.posix.basename(relative)) });
    if (found.length < group.length) throw new Error(NOT_FOUND);
  }
}

class FileOperations {
  constructor({ integrationDir, cacheRoot, remote, trash, confirmDelete, progress = () => {}, clipboard, clipboardWrites = new ClipboardWrites() }) {
    Object.assign(this, { integrationDir, cacheRoot, remote, trash, confirmDelete, progress, clipboardWrites });
    this.clipboard = clipboard || ((action, paths) => fileClipboard(integrationDir, action, paths));
    this.move = async (source, target) => {
      if (process.platform !== 'win32') return fs.rename(source, target);
      return fileClipboard(integrationDir, 'move', [source, target]).catch(async error => { throw await movedRefusal(error, source, target); });
    };
    // On Windows a file written to take another's place has the folder's permissions: it is given those of the other.
    this.keepAccess = async (source, target) => { if (process.platform === 'win32') await fileClipboard(integrationDir, 'access', [source, target]); };
    // Downloads left by an earlier run (one that ended without cleaning up) go at startup, before any new download starts.
    this.cleaning = Promise.resolve();
    this.startup = this.cleanupCache().catch(() => {});
  }
  async run(projectId, text, operation, callback) {
    if (this.busy) throw new Error(BUSY);
    const controller = new AbortController();
    const { signal } = controller;
    this.busy = { projectId, controller };
    const progress = operation ? { operation, doneFiles: 0, totalFiles: 0, transferredBytes: 0, totalBytes: 0 } : {};
    let connection, lastUpdate = -Infinity;
    const remote = () => connection ??= this.remote(projectId);
    const check = () => { if (signal.aborted) throw new Error('已取消文件操作。'); };
    const request = (op, data) => {
      check();
      return remote().request(op, data, { signal });
    };
    const update = (text, name) => {
      const now = Date.now();
      if (now - lastUpdate < 100) return;
      lastUpdate = now;
      this.progress({ projectId, text, ...progress, ...(name && { currentName: name }) });
    };
    try {
      update(text);
      const result = await inWords(callback({ progress, check, update, request, remote, signal }));
      check();
      return result;
    } catch (error) { check(); throw error; }
    finally { this.busy = null; this.progress(null); }
  }
  cancel() { this.busy?.controller.abort(); }
  create(...args) { return inWords(this.createEntry(...args)); }
  async createEntry(project, directory, name, kind) {
    const ssh = project.kind === 'ssh', normalized = (ssh ? remotePath : cleanRelative)(directory, true); cleanName(name, ssh);
    if (!['file', 'directory'].includes(kind)) throw new Error('无效的文件类型。');
    if (ssh) return this.remote(project.id).request('create', { path: normalized, name, kind });
    const parent = await directoryPath(project, normalized);
    const filename = path.join(parent, name);
    await (kind === 'directory' ? fs.mkdir(filename) : fs.writeFile(filename, '', { flag: 'wx' }));
    return { path: path.posix.join(normalized, name), kind };
  }
  // beforeRename asks about text the rename would lose, once nothing known stands in its way.
  rename(...args) { return inWords(this.renameEntry(...args)); }
  async renameEntry(project, relative, name, beforeRename) {
    const ssh = project.kind === 'ssh';
    const normalized = (ssh ? remotePath : cleanRelative)(relative); cleanName(name, ssh);
    if (path.posix.basename(normalized) === name) return { path: normalized };
    if (beforeRename) {
      await (ssh ? checkRemoteRename(this.remote(project.id), normalized, name) : localRename(project, normalized, name));
      if (!await beforeRename()) throw new Error('已取消重命名。');
    }
    if (ssh) return this.remote(project.id).request('rename', { path: normalized, name });
    // Looked at again after the question: a save made for it replaced the file, and others had time to take the name.
    const { source, target, caseOnly } = await localRename(project, normalized, name);
    // The non-overwriting Windows move refuses a folder whose name changes only in case; here the target is the source itself.
    await (caseOnly ? fs.rename : this.move)(source, target);
    return { path: path.posix.join(path.posix.dirname(normalized), name) };
  }
  async remove(project, paths, beforeDelete) {
    if (this.busy || this.confirming) throw new Error(BUSY);
    const chosen = project.kind === 'ssh' ? remoteSelections(paths) : selections(paths, false);
    this.confirming = true;
    try {
      if (!await this.confirmDelete(project, chosen)) return { deleted: [] };
      if (this.busy) throw new Error(BUSY);
      if (beforeDelete) {
        await checkPresent(project, () => this.remote(project.id), chosen);
        if (!await beforeDelete(chosen)) return { deleted: [] };
      }
    } finally {
      this.confirming = false;
    }
    return this.run(project.id, '正在删除文件…', null, async ({ update, check, request }) => {
      const deleted = [];
      for (const relative of chosen) {
        check(); update(`正在删除：${path.posix.basename(relative)}`);
        if (project.kind === 'ssh') await request('remove', { path: relative });
        else await this.trash(await entryPath(project, relative));
        deleted.push(relative);
      }
      return { deleted };
    });
  }
  async copy(project, paths) {
    const chosen = project.kind === 'ssh' ? remoteSelections(paths, true) : selections(paths);
    return this.run(project.id, '正在复制文件…', 'copy', async job => {
      const revision = this.clipboardWrites.reserve();
      const files = [];
      let destination;
      try {
        if (project.kind !== 'ssh') {
          for (const relative of chosen) files.push(await entryPath(project, relative, true));
        } else {
          await this.startup;
          await fs.mkdir(this.cacheRoot, { recursive: true });
          destination = this.staging = await fs.mkdtemp(path.join(this.cacheRoot, 'clipboard-'));
          const items = await scanItems(job, chosen, scanRemote);
          for (const item of items) {
            job.check();
            // Each selection keeps its basename for paste, even when another selection has the same name.
            const staging = path.join(destination, String(files.length));
            await fs.mkdir(staging);
            const filename = path.join(await fs.realpath(staging), item.name);
            await downloadItem(job, item, filename, false);
            files.push(filename);
          }
        }
        const write = async () => {
          if (destination) await fs.writeFile(path.join(destination, COMMITTED), '');
          job.check(); return this.clipboard('copy', files);
        };
        if (!await this.clipboardWrites.commit(revision, write)) return { count: 0, superseded: true };
        // Committed FileDrop paths must remain available to the eventual paste. The previous download stays until the next
        // commit: another program may still be pasting it.
        this.lastRemoteCopy = destination ? { projectId: project.id, paths: chosen, stagedPaths: [...files], revision } : null;
        if (destination) {
          [this.previousCache, this.clipboardCache] = [this.clipboardCache, destination];
          destination = null;
          await this.cleanupCache().catch(() => {});
        }
        return { count: files.length };
      } finally {
        this.staging = null;
        if (destination && path.dirname(path.resolve(destination)) === path.resolve(this.cacheRoot)) await fs.rm(destination, { recursive: true, force: true });
      }
    });
  }
  // Remote downloads other than the current and previous committed ones. The download in progress is never touched. After
  // a restart the clipboard's download is unknown. Keep the newest commit for up to seven days, based on its marker.
  // Serialize cleanups so startup and later calls never race fs.rm on the same directory (EPERM on Windows).
  cleanupCache() {
    const next = this.cleaning.then(() => this.runCleanupCache());
    this.cleaning = next.catch(() => {});
    return next;
  }
  async runCleanupCache() {
    if (!this.cacheRoot) return;
    const root = path.resolve(this.cacheRoot);
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const staging = this.staging && path.resolve(this.staging);
    const folders = entries.filter(entry => entry.isDirectory() && entry.name.startsWith('clipboard-')).map(entry => path.join(root, entry.name))
      .filter(folder => path.dirname(path.resolve(folder)) === root && folder !== staging);
    if (!this.clipboardCache) {
      const cutoff = BigInt(Date.now() - 7 * 86400000) * 1000000n;
      const commits = await Promise.all(folders.map(folder => fs.lstat(path.join(folder, COMMITTED), { bigint: true }).then(info => info.isFile() ? info.mtimeNs : -1n, () => -1n)));
      const newest = commits.reduce((best, time, index) => time >= 0n && time >= cutoff && (best < 0 || time > commits[best]) ? index : best, -1);
      if (newest >= 0) this.clipboardCache = folders[newest];
    }
    const keep = [this.clipboardCache, this.previousCache].filter(Boolean).map(folder => path.resolve(folder));
    await Promise.all(folders.filter(folder => !keep.includes(folder)).map(folder => fs.rm(folder, { recursive: true, force: true })));
  }
  async uploadLocal(projectId, directory, localPaths, options = { conflict: 'ask' }) {
    remotePath(directory, true);
    const paths = transferPaths(localPaths, localPath);
    const mode = conflictMode(options);
    return this.run(projectId, `正在上传：${path.basename(paths[0])}`, 'upload', job => uploadEntries(job, directory, paths, mode));
  }
  async downloadEntries(projectId, relativePaths, targetDir, options = { conflict: 'ask' }) {
    const paths = remoteSelections(relativePaths);
    const selected = localPath(targetDir);
    const mode = conflictMode(options);
    return this.run(projectId, `正在下载：${path.posix.basename(paths[0])}`, 'download', async job => {
      const target = await checkDirectory(selected, true);
      const items = await scanItems(job, paths, scanRemote);
      if (mode === 'ask') {
        const existing = new Map();
        for (const { name } of items) {
          job.check();
          const kind = await localKind(path.join(target, name));
          if (kind) existing.set(name, kind);
        }
        const conflict = checkConflicts(items, existing, job.progress);
        if (conflict) return conflict;
      }
      const saved = [], skipped = [], overwritten = [];
      for (const item of items) {
        job.check();
        const name = mode === 'rename' ? await unusedName(target, item.name) : item.name;
        const filename = path.join(target, name);
        const savedTo = path.join(selected, name);
        if (mode === 'skip' && await localKind(filename)) { skipped.push(savedTo); continue; }
        if (await downloadItem(job, item, filename, mode === 'overwrite')) overwritten.push(savedTo);
        saved.push(savedTo);
      }
      return { status: 'done', targetDir: selected, saved, skipped, overwritten, bytes: job.progress.transferredBytes };
    });
  }
  async paste(project, directory, options) {
    const ssh = typeof project === 'string' || project.kind === 'ssh';
    const projectId = typeof project === 'string' ? project : project.id;
    const normalized = ssh ? remotePath(directory, true) : cleanRelative(directory, true);
    const mode = options === undefined ? 'rename' : conflictMode(options);
    return this.run(projectId, '正在粘贴文件…', 'paste', async job => {
      const sources = await this.clipboard('read');
      job.check();
      if (!Array.isArray(sources) || !sources.length) throw new Error('剪贴板中没有可粘贴的文件。');
      if (!ssh) return this.pasteLocal(project, normalized, sources, job);
      const copy = this.lastRemoteCopy;
      const direct = copy?.projectId === projectId && copy.stagedPaths.length === sources.length && copy.stagedPaths.every((value, i) => sources[i] === value);
      const result = await uploadEntries(job, normalized, transferPaths(sources, localPath), mode, direct ? copy.paths : null);
      if (result.status === 'conflict') return { ...result, pasted: [] };
      const { uploaded: pasted, skipped, overwritten } = result;
      return options === undefined ? { pasted } : { status: 'done', pasted, skipped, overwritten };
    });
  }
  async pasteLocal(project, directory, sources, { update, check }) {
    if (sources.length > TRANSFER_LIMITS.maxSelections) throw new Error('剪贴板中没有可粘贴的文件。');
    const pasted = [];
    for (const source of sources) {
      check(); if (typeof source !== 'string' || !path.isAbsolute(source)) throw new Error('无效的剪贴板文件。');
      const name = cleanName(path.basename(source)); update(`正在粘贴：${name}`, name);
      const parent = await directoryPath(project, directory);
      const info = await fs.lstat(source);
      if (info.isDirectory() && inside(await fs.realpath(source), parent)) throw new Error('不能把文件夹复制到它自身内部。');
      const targetName = await unusedName(parent, name);
      const staging = path.join(parent, `.agentrix-copy-${randomUUID()}`);
      try {
        await fs.cp(source, staging, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, filter: async (from, to) => { check(); return !await copyJunction(from, to); } });
        check();
        const target = path.join(parent, targetName);
        try { await fs.lstat(target); throw new Error('目标文件已存在，请重试。'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        await this.move(staging, target);
        pasted.push(path.posix.join(directory, targetName));
      } finally { if (path.dirname(path.resolve(staging)) === parent) await fs.rm(staging, { recursive: true, force: true }); }
    }
    return { pasted };
  }
}

async function localKind(filename) {
  let info;
  try { info = await fs.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (info.isSymbolicLink()) return 'link';
  if (info.isDirectory()) return 'directory';
  if (info.isFile()) return 'file';
  throw new Error(UNSUPPORTED);
}
async function checkDirectory(directory, selected = false) {
  if (await localKind(directory) !== 'directory') throw new Error(UNSUPPORTED);
  // Resolve aliases above the selected directory once. Below it every parent must stay canonical.
  const resolved = await fs.realpath(directory);
  if (!selected && path.relative(directory, resolved)) throw new Error(UNSUPPORTED);
  return resolved;
}

async function downloadItem(job, item, filename, overwrite) {
  job.check();
  await checkDirectory(path.dirname(filename));
  const existing = overwrite && await localKind(filename);
  if (existing) checkOverwrite(existing, item.kind, false);
  try {
    if (item.kind === 'file') return await downloadFile(job, item, filename, overwrite);
    if (!existing) await fs.mkdir(filename);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('目标文件已存在，请重试。');
    throw error;
  }
  for (const child of item.children) await downloadItem(job, child, path.join(filename, child.name), overwrite);
  return !!existing;
}

async function installDownload(job, item, temp, filename, overwrite) {
  const parent = path.dirname(filename);
  const verify = async () => {
    const meta = await job.request('stat', { path: item.source, revision: item.revision });
    if (meta?.file !== true || meta.revision !== item.revision || meta.size !== item.size || meta.modifiedAt !== item.modifiedAt
      || meta.link || (meta.realPath !== undefined && meta.realPath !== item.source)) throw new Error('远程文件已变化，请重试。');
    await checkDirectory(parent);
    job.check();
  };
  for (let attempt = 0; ; attempt++) {
    await verify();
    const existing = overwrite && await localKind(filename);
    if (existing) checkOverwrite(existing, 'file', false);
    job.check();
    try {
      if (overwrite) await fs.rename(temp, filename);
      else await fs.link(temp, filename);
      return !!existing;
    } catch (error) {
      // EISDIR: how Node reports Windows' refusal on FAT32 and exFAT.
      if (!overwrite && ['EISDIR', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV', 'ENOSYS'].includes(error.code)) {
        await verify();
        await fs.copyFile(temp, filename, fs.constants.COPYFILE_EXCL);
        return false;
      }
      if (!overwrite || process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 8) throw error;
      await delay(Math.min((attempt + 1) * 100, 400), undefined, { signal: job.signal });
    }
  }
}

async function downloadFile(job, item, filename, overwrite) {
  const { source, name, size, revision } = item;
  const temp = path.join(path.dirname(filename), `.agentrix-download-${randomUUID()}.tmp`);
  let handle = await fs.open(temp, 'wx', 0o600);
  try {
    job.update(`正在下载：${name}`, name);
    for (let offset = 0; offset < size;) {
      const length = Math.min(CHUNK_BYTES, size - offset);
      const encoded = await job.request('read', { path: source, offset, length, revision });
      if (typeof encoded !== 'string') throw new Error('远程文件信息无效。');
      const bytes = Buffer.from(encoded, 'base64');
      if (!bytes.length || bytes.length > length) throw new Error('远程文件已变化，请重试。');
      await handle.writeFile(bytes);
      offset += bytes.length;
      job.progress.transferredBytes += bytes.length;
      job.update(`正在下载：${name}`, name);
    }
    await handle.sync();
    await handle.close();
    handle = null;
    const replaced = await installDownload(job, item, temp, filename, overwrite);
    job.progress.doneFiles++;
    job.update(`正在下载：${name}`, name);
    return replaced;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

async function remoteKinds(job, directory, items) {
  const existing = new Map();
  const limit = TRANSFER_LIMITS.maxSelections;
  for (let i = 0; i < items.length; i += limit) {
    const names = items.slice(i, i + limit).map(item => item.name);
    const entries = await job.request('exists', { path: directory, names });
    for (const { name, kind } of entries) {
      if (!['file', 'directory', 'link'].includes(kind)) throw new Error(BAD_LISTING);
      existing.set(name, kind);
    }
  }
  return existing;
}

async function uploadEntries(job, directory, paths, mode, direct) {
  let items;
  if (mode === 'ask') {
    items = await scanItems(job, paths, scanLocal);
    const conflict = checkConflicts(items, await remoteKinds(job, directory, items), job.progress);
    if (conflict) return conflict;
    mode = 'rename';
  }
  if (direct) {
    job.check();
    const { signal } = job;
    const remote = job.remote(), copyId = randomUUID();
    const cancel = () => { remote.request('copy-cancel', { copyId }).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await remote.request('copy', { sources: direct, directory, conflict: mode, copyId }, { signal, timeout: 10 * 60 * 1000 });
      return { status: 'done', uploaded: result.copied, skipped: result.skipped, overwritten: result.overwritten };
    } catch (error) {
      job.check();
      // Only a vanished source permits a staged upload. A local timeout drops the request without aborting its signal.
      if (error.code !== 'ENOENT' && !/\[Errno 2\]|\bENOENT\b|No such file or directory/.test(error.message)) {
        cancel();
        throw error;
      }
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
  items ??= await scanItems(job, paths, scanLocal);
  const existing = mode === 'rename' ? new Map() : await remoteKinds(job, directory, items);
  const uploaded = [], skipped = [], overwritten = [];
  for (const item of items) {
    job.check();
    const target = path.posix.join(directory, item.name);
    const kind = existing.get(item.name);
    if (kind && mode === 'skip') { skipped.push(target); continue; }
    uploaded.push(await uploadItem(job, item, directory, kind));
    if (kind) overwritten.push(target);
    if (mode !== 'rename') existing.set(item.name, item.kind);
  }
  return { status: 'done', uploaded, skipped, overwritten, bytes: job.progress.transferredBytes };
}

async function uploadItem(job, item, directory, existing) {
  job.check();
  if (existing) checkOverwrite(existing, item.kind, true);
  const { name, kind, source, size } = item;
  if (kind === 'directory') {
    const target = existing ? path.posix.join(directory, name) : (await job.request('create', { path: directory, name, kind, unique: true })).path;
    remotePath(target);
    const kinds = existing && await remoteKinds(job, target, item.children);
    for (const child of item.children) await uploadItem(job, child, target, kinds && kinds.get(child.name));
    return target;
  }
  job.update(`正在上传：${name}`, name);
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = await fs.open(source, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let transfer;
  try {
    // The source may have been replaced between the local scan and the conflict check.
    const info = await handle.stat();
    if (!info.isFile() || info.size !== size || info.dev !== item.dev || info.ino !== item.ino) throw new Error('源文件已变化，请重试。');
    transfer = await job.request('upload-start', { directory, name, size, overwrite: !!existing });
    const buffer = Buffer.alloc(Math.min(size, CHUNK_BYTES));
    for (let offset = 0; offset < size;) {
      job.check();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) throw new Error('源文件已变化，请重试。');
      await job.request('upload-chunk', { transfer: transfer.id, offset, data: buffer.subarray(0, bytesRead).toString('base64') });
      offset += bytesRead;
      job.progress.transferredBytes += bytesRead;
      job.update(`正在上传：${name}`, name);
    }
    const result = await job.request('upload-finish', { transfer: transfer.id });
    job.progress.doneFiles++;
    job.update(`正在上传：${name}`, name);
    return remotePath(result.path);
  } catch (error) {
    // Cleanup must outlive the operation's aborted signal and never hold up cancellation.
    if (transfer) job.remote().request('upload-cancel', { transfer: transfer.id }).catch(() => {});
    throw error;
  } finally { await handle.close(); }
}

module.exports = { FileOperations, cleanName, selections, directoryPath, TRANSFER_LIMITS };
