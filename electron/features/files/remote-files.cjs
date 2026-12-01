const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const DOWNLOAD_CHUNK_BYTES = 256 * 1024;
const DIRECTORY_STAT_CONCURRENCY = 8;
const DIRECTORY_STAT_TIMEOUT_MS = 5000;

function cleanRemoteFilePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 4096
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
  if (typeof app?.getPath !== 'function') return name;
  try {
    const downloads = app.getPath('downloads');
    return downloads ? path.join(downloads, name) : name;
  } catch {
    return name;
  }
}

async function writeAll(handle, bytes) {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
    if (!bytesWritten) throw new Error('远程文件已变化，请重试。');
    written += bytesWritten;
  }
}

async function replaceFile(source, target) {
  for (let attempt = 0; ; attempt++) {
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

async function enrichRemoteDirectory(remote, listing) {
  if (!listing || !Array.isArray(listing.entries) || !listing.entries.length) return listing;
  const entries = listing.entries.slice();
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      const index = cursor++;
      const entry = entries[index];
      if (!entry || typeof entry.path !== 'string' || !entry.path) continue;
      const needsSize = entry.kind === 'file' && entry.size === undefined;
      const needsTime = entry.mtimeMs === undefined;
      if (!needsSize && !needsTime) continue;
      try {
        const meta = await remote.request('stat', { path: entry.path }, { timeout: DIRECTORY_STAT_TIMEOUT_MS });
        entries[index] = withEntryMeta(entry, meta);
      } catch {
        // Broken or escaping links and minimal mocks keep the base entry fields intact.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DIRECTORY_STAT_CONCURRENCY, entries.length) }, worker));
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
      const encoded = await remote.request('read', { path: cleanPath, offset: written, length });
      if (typeof encoded !== 'string') throw new Error('远程文件信息无效。');
      const bytes = Buffer.from(encoded, 'base64');
      if (!bytes.length || bytes.length > length) throw new Error('远程文件已变化，请重试。');
      await writeAll(handle, bytes);
      written += bytes.length;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await replaceFile(tempPath, savedTo);
    moved = true;
    return { savedTo, bytes: written };
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (!moved) await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  }
}

module.exports = { cleanRemoteFilePath, enrichRemoteDirectory, downloadRemoteFile, DOWNLOAD_CHUNK_BYTES };
