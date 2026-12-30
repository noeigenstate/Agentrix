const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { namesStream } = require('../../project-files.cjs');

const DOWNLOAD_CHUNK_BYTES = 256 * 1024;
const DIRECTORY_STAT_CONCURRENCY = 8;
const DIRECTORY_STAT_TIMEOUT_MS = 5000;

function cleanRemoteFilePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || Buffer.byteLength(relativePath) > 4096 || path.win32.isAbsolute(relativePath)
    || /[\x00-\x1f\x7f\\]/.test(relativePath) || relativePath.startsWith('/')) {
    throw new Error('无效的远程文件路径。');
  }
  const parts = relativePath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('无效的远程文件路径。');
  }
  return parts.join('/');
}

function escapesRemoteRoot(value) {
  if (typeof value !== 'string') return false;
  if (value.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(value)) return true;
  return value.split('/').includes('..');
}

function safeDefaultName(relativePath) {
  const base = path.posix.basename(relativePath);
  const cleaned = process.platform === 'win32' ? base.replace(/[<>:"/\\|?*]/g, '_') : base;
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'download';
}

function defaultDownloadPath(app, relativePath) {
  const name = safeDefaultName(relativePath);
  const downloads = downloadsFolder(app);
  return downloads ? path.join(downloads, name) : name;
}

function downloadsFolder(app) {
  try { return app?.getPath?.('downloads'); }
  catch { return undefined; }
}

async function pickPaths(dialog, getWindow, options) {
  if (typeof dialog?.showOpenDialog !== 'function') throw new Error('无法打开保存文件对话框。');
  const owner = getWindow?.();
  const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  if (!picked || picked.canceled || picked.cancelled || !picked.filePaths?.length) return { cancelled: true };
  return { cancelled: false, paths: picked.filePaths };
}

async function pickLocalForUpload({ project, kind, dialog, getWindow }) {
  if (project?.kind !== 'ssh') throw new Error('无效的项目。');
  if (kind !== 'files' && kind !== 'folders') throw new Error('无效的文件类型。');
  return pickPaths(dialog, getWindow, { properties: [kind === 'files' ? 'openFile' : 'openDirectory', 'multiSelections'] });
}

function createRemoteDownloadTokens() {
  const pending = new Map();
  return {
    issue(projectId, targetDir, paths) {
      const token = randomUUID();
      if (pending.size >= 16) pending.delete(pending.keys().next().value);
      pending.set(token, { projectId, targetDir, paths: [...paths], expires: Date.now() + 5 * 60000 });
      return token;
    },
    consume(token, projectId, paths) {
      const saved = pending.get(token);
      pending.delete(token);
      if (!saved || saved.expires <= Date.now() || saved.projectId !== projectId || saved.paths.length !== paths.length || saved.paths.some((value, i) => value !== paths[i])) {
        throw new Error('下载确认已过期，请重新选择目标目录。');
      }
      return saved.targetDir;
    },
  };
}

async function downloadRemoteEntries({ project, relativePaths, options = {}, fileOperations, tokens, dialog, app, getWindow }) {
  if (project?.kind !== 'ssh') throw new Error('仅支持从 SSH 远程项目下载文件。');
  if (!Array.isArray(relativePaths) || !relativePaths.length) throw new Error('请选择要操作的文件。');
  if (relativePaths.length > 2000) throw new Error('待传输的文件数量超过上限。');
  const paths = Array.from(relativePaths, cleanRemoteFilePath);
  if (paths.some(namesStream)) throw new Error('无效的远程文件路径。');
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('无效的运行选项。');
  const { token, conflict = 'ask' } = options;
  if (!['ask', 'rename', 'overwrite', 'skip'].includes(conflict)) throw new Error('无效的运行选项。');
  let targetDir;
  if (token !== undefined) {
    targetDir = tokens.consume(token, project.id, paths);
  } else {
    const picked = await pickPaths(dialog, getWindow, { properties: ['openDirectory', 'createDirectory'], defaultPath: downloadsFolder(app) });
    if (picked.cancelled) return picked;
    [targetDir] = picked.paths;
  }
  const result = await fileOperations.downloadEntries(project.id, paths, targetDir, { conflict });
  if (result.status !== 'conflict') return result;
  return { status: 'conflict', token: tokens.issue(project.id, targetDir, paths), targetName: path.basename(targetDir) || targetDir, conflicts: result.conflicts };
}

async function writeAll(handle, bytes) {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
    if (!bytesWritten) throw new Error('远程文件已变化，请重试。');
    written += bytesWritten;
  }
}

async function replaceFile(source, target, verify) {
  for (let attempt = 0; ; attempt++) {
    await verify();
    try {
      await fs.promises.rename(source, target);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 8) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min((attempt + 1) * 100, 400)));
    }
  }
}

function withEntryMeta(entry, meta) {
  if (!meta || typeof meta !== 'object' || escapesRemoteRoot(meta.realPath)) return entry;
  const enriched = { ...entry };
  const isRegular = meta.file === true || (meta.file === undefined && entry.kind === 'file');
  if (isRegular && Number.isSafeInteger(meta.size) && meta.size >= 0 && enriched.size === undefined) {
    enriched.size = meta.size;
  }
  const mtimeMs = Number.isFinite(meta.mtimeMs) ? meta.mtimeMs
    : Number.isFinite(meta.modifiedAt) ? meta.modifiedAt : undefined;
  if (mtimeMs !== undefined && enriched.mtimeMs === undefined) enriched.mtimeMs = mtimeMs;
  return enriched;
}

// remote-connection.cjs refuses a request over its limit in these words. The far side's own errors hold file names, so no other words are looked for.
const REMOTE_BUSY = '远程请求较多，请稍后重试。';

function shouldStopEnrichment(remote, error, controller) {
  if (remote?.closed || remote?.exited || controller.signal.aborted) return true;
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'ETIMEDOUT') return true;
  return error?.message === REMOTE_BUSY;
}

async function enrichRemoteDirectory(remote, listing, options = {}) {
  if (!listing || !Array.isArray(listing.entries) || !listing.entries.length) return listing;
  if (remote?.closed || remote?.exited) return listing;
  const budgetMs = Math.max(1, options.budgetMs ?? DIRECTORY_STAT_TIMEOUT_MS);
  const concurrency = Math.max(1, options.concurrency ?? DIRECTORY_STAT_CONCURRENCY);
  const entries = listing.entries.slice();
  const controller = new AbortController();
  const deadlineAt = Date.now() + budgetMs;
  let cursor = 0, stopped = false;
  const aborted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(Object.assign(new Error('Remote request cancelled'), { name: 'AbortError' })), { once: true });
  });
  aborted.catch(() => {});
  const timer = setTimeout(() => { stopped = true; controller.abort(); }, budgetMs);
  timer.unref?.();
  const worker = async () => {
    while (!stopped && cursor < entries.length) {
      if (remote?.closed || remote?.exited || controller.signal.aborted) { stopped = true; break; }
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) { stopped = true; controller.abort(); break; }
      const index = cursor++;
      const entry = entries[index];
      if (!entry || typeof entry.path !== 'string' || !entry.path) continue;
      const needsSize = entry.kind === 'file' && entry.size === undefined;
      const needsTime = entry.mtimeMs === undefined;
      if (!needsSize && !needsTime) continue;
      try {
        const meta = await Promise.race([
          remote.request('stat', { path: entry.path }, { timeout: remaining, signal: controller.signal }),
          aborted,
        ]);
        entries[index] = withEntryMeta(entry, meta);
      } catch (error) {
        if (shouldStopEnrichment(remote, error, controller)) { stopped = true; controller.abort(); break; }
        // Broken or escaping links and minimal mocks keep the base entry fields intact.
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
  } finally {
    clearTimeout(timer);
  }
  return { ...listing, entries };
}

async function inspectRemoteFile(remote, cleanPath) {
  if (remote.ready) await remote.ready;
  const root = remote.info?.root;
  if (typeof root === 'string' && root.startsWith('/')) {
    const check = path.posix.relative(root, path.posix.resolve(root, cleanPath));
    if (!check || check === '..' || check.startsWith('../')) throw new Error('该链接指向远程项目目录之外。');
  }
  const meta = await remote.request('stat', { path: cleanPath });
  if (!meta || typeof meta !== 'object') throw new Error('远程文件信息无效。');
  if (escapesRemoteRoot(meta.realPath)) throw new Error('该链接指向远程项目目录之外。');
  if (meta.directory === true) throw new Error('暂不支持下载文件夹，请选择普通文件。');
  if (meta.file !== true) throw new Error('只能下载普通文件。');
  if (meta.realPath !== undefined && (typeof meta.realPath !== 'string' || !meta.realPath || meta.realPath === '.')) {
    throw new Error('远程文件信息无效。');
  }
  if (!Number.isSafeInteger(meta.size) || meta.size < 0) throw new Error('远程文件信息无效。');
  if (meta.revision !== undefined && (typeof meta.revision !== 'string' || !meta.revision)) throw new Error('远程文件信息无效。');
  return meta;
}

async function downloadRemoteFile({ project, relativePath, remote, dialog, getWindow, app, chunkBytes = DOWNLOAD_CHUNK_BYTES }) {
  if (!project || project.kind !== 'ssh') throw new Error('仅支持从 SSH 远程项目下载文件。');
  const cleanPath = cleanRemoteFilePath(relativePath);
  const meta = await inspectRemoteFile(remote, cleanPath);
  if (typeof dialog?.showSaveDialog !== 'function') throw new Error('无法打开保存文件对话框。');
  const options = { defaultPath: defaultDownloadPath(app, cleanPath) };
  const owner = getWindow?.();
  const picked = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
  if (!picked || picked.canceled || picked.cancelled || !picked.filePath) return { cancelled: true };
  const savedTo = picked.filePath;
  const tempPath = path.join(path.dirname(savedTo), `.agentrix-download-${randomUUID()}.tmp`);
  let handle = await fs.promises.open(tempPath, 'wx');
  let written = 0;
  let moved = false;
  try {
    while (written < meta.size) {
      const length = Math.min(chunkBytes, meta.size - written);
      const encoded = await remote.request('read', { path: cleanPath, offset: written, length, revision: meta.revision });
      if (typeof encoded !== 'string') throw new Error('远程文件信息无效。');
      const bytes = Buffer.from(encoded, 'base64');
      if (!bytes.length || bytes.length > length) throw new Error('远程文件已变化，请重试。');
      await writeAll(handle, bytes);
      written += bytes.length;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await replaceFile(tempPath, savedTo, async () => {
      const current = await remote.request('stat', { path: cleanPath, revision: meta.revision });
      if (current?.file !== true || current.revision !== meta.revision || current.size !== meta.size || current.modifiedAt !== meta.modifiedAt
        || current.realPath !== meta.realPath || current.link !== meta.link) throw new Error('远程文件已变化，请重试。');
    });
    moved = true;
    return { savedTo, bytes: written };
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (!moved) await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  }
}

module.exports = { cleanRemoteFilePath, enrichRemoteDirectory, downloadRemoteFile, DOWNLOAD_CHUNK_BYTES, pickLocalForUpload, createRemoteDownloadTokens, downloadRemoteEntries };
