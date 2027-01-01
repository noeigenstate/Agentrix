const path = require('node:path');
const fs = require('node:fs');
const { findFiles, listDirectory, readProjectFile, projectFileState, saveProjectFile, writtenPreview, plainRefusal, inWords, checkEditSize, resolveProjectPath,
  VIDEO_TYPES } = require('../../project-files.cjs');
const { projectPaths } = require('../../project-paths.cjs');
const { FILE_POSITION, withoutPosition, resolveTerminalLink, resolveRevealPath } = require('../../terminal-links.cjs');
const { previewLocation, failure, SSH_OUTSIDE } = require('./preview-location.cjs');
const { isPageFile } = require('./file-kind.cjs');
const { editorPath } = require('./editor-guard.cjs');
const { createKeptFiles, createWrittenVersions, isWritten, writtenAs, localDisk, remoteDisk } = require('./kept-files.cjs');
const { findInFile } = require('./file-search.cjs');
const { downloadRemoteFile, enrichRemoteDirectory, pickLocalForUpload, createRemoteDownloadTokens, downloadRemoteEntries } = require('./remote-files.cjs');

function registerFilesIpc(deps) {
  const { handle, listen, findProject, remoteFor, fileOperations, clipboardWrites, clipboard, affectsEditor, allowEditorClose, dialog, app, getWindow,
    getActiveFileTree, setActiveFileTree, setActiveTerminal, send } = deps;
  const tokens = createRemoteDownloadTokens();
  const directoryReads = new Map();
  const cloneListing = listing => listing && Array.isArray(listing.entries) ? { ...listing, entries: listing.entries.slice() } : listing;
  let fileProgress = null;
  // The same page asked for again while it is being read is read once; one asked for over a new connection never waits for the lost one's answer.
  handle('project:directory', async (id, relativePath = '', offset = 0) => {
    const project = findProject(id), remote = project.kind === 'ssh' ? remoteFor(id) : null;
    const key = `${project.id}\0${project.kind}\0${project.path}\0${typeof relativePath}:${String(relativePath)}\0${typeof offset}:${String(offset)}`;
    let read = directoryReads.get(key);
    if (read?.remote !== remote) {
      const run = async () => remote ? enrichRemoteDirectory(remote, await inWords(remote.request('directory', { path: relativePath, offset })))
        : listDirectory(project, relativePath, offset);
      const started = { remote, listing: run().finally(() => { if (directoryReads.get(key) === started) directoryReads.delete(key); }) };
      directoryReads.set(key, read = started);
    }
    return cloneListing(await read.listing);
  });
  handle('project:download-entry', (id, relativePath) => {
    const project = findProject(id);
    return inWords(downloadRemoteFile({ project, relativePath, remote: project.kind === 'ssh' ? remoteFor(id) : null, dialog, app, getWindow }));
  });
  handle('project:upload-pick', (id, kind) => pickLocalForUpload({ project: findProject(id), kind, dialog, getWindow }));
  handle('project:upload-entries', (id, directory, localPaths, options) => {
    const project = findProject(id);
    if (project.kind !== 'ssh') throw new Error('无效的项目。');
    return fileOperations.uploadLocal(project.id, directory, localPaths, options);
  });
  handle('project:download-entries', (id, relativePaths, options) => downloadRemoteEntries({
    project: findProject(id), relativePaths, options, fileOperations, tokens, dialog, app, getWindow,
  }));
  handle('project:findFiles', (projectId, query) => findFiles(findProject(projectId), query));
  handle('project:create-entry', (id, directory, name, kind) => fileOperations.create(findProject(id), directory, name, kind));
  // Whether unsaved text in what a rename or delete takes away may go; the project may have gone while that was asked.
  async function leaveEditor(id, paths) {
    const project = findProject(id);
    return !affectsEditor(project.id, paths, project.kind !== 'ssh') || await allowEditorClose() && !!findProject(id);
  }
  handle('project:rename-entry', (id, relative, name) => keptFollow(id, relative, () => fileOperations.rename(findProject(id), relative, name, () => leaveEditor(id, [relative]))));
  handle('project:delete-entries', (id, paths) => fileOperations.remove(findProject(id), paths, chosen => leaveEditor(id, chosen)));
  handle('project:copy-entries', (id, paths) => fileOperations.copy(findProject(id), paths));
  handle('project:copy-paths', async (id, paths, format) => {
    const project = findProject(id);
    const revision = clipboardWrites.reserve();
    const remote = project.kind === 'ssh' && format === 'absolute' ? remoteFor(id) : null;
    if (remote) await remote.ready;
    const value = projectPaths(project, paths, format, remote?.info.root);
    if (!await clipboardWrites.commit(revision, () => clipboard.writeText(value))) return { count: 0, superseded: true };
    return { count: paths.length };
  });
  handle('project:paste-entries', (id, directory, options) => {
    const project = findProject(id);
    return fileOperations.paste(project.kind === 'ssh' ? project.id : project, directory, options);
  });
  handle('files:progress', () => fileProgress);
  handle('files:cancel', () => fileOperations.cancel());
  listen('files:focus', (id, focused) => { if (focused) { findProject(id); setActiveFileTree(id); setActiveTerminal(null); } else if (getActiveFileTree() === id) setActiveFileTree(null); });
  const keptFollow = registerFilePreviews(deps);
  registerFileLinks(deps);
  function setProgress(value) { fileProgress = value; send('files:progress', value); }
  return { setProgress };
}

// What a server's refusal of a write means, in words.
function plainRemoteError(error) {
  const number = /^\[Errno (\d+)\]/.exec(error?.message)?.[1];
  const words = ['1', '13', '30'].includes(number) ? '服务器上的这个文件是只读的，或没有写入权限，没有保存。' : ['2', '20'].includes(number) ? '文件已被删除或改名，没有保存。'
    : number === '28' ? '磁盘已满，没有保存。' : null;
  return words ? new Error(words) : error;
}

async function saveRemoteFile(remote, path, page, revision, content) {
  const bytes = Buffer.from(content, 'utf8');
  const request = { path, page, revision, data: bytes.toString('base64') };
  if (remote.ready) await remote.ready;
  if (remote.info?.saveMetadata) request.metadataOnly = true;
  // A large text over a slow line takes longer than other requests are given.
  const result = await remote.request('save-file', request, bytes.length > 1024 * 1024 ? { timeout: 120_000 } : undefined).catch(error => { throw plainRemoteError(error); });
  // A replacement immediately after the write returns a fresh preview, not the range we sent.
  if (typeof result.crlf !== 'boolean') return result;
  const { crlf, ...preview } = result;
  const text = bytes.toString('utf8');
  return { ...preview, content: crlf ? text.replace(/\r?\n/g, '\r\n') : text };
}

function registerFilePreviews({ handle, findProject, remoteFor, fileOperations, previewResources, app }) {
  const fileSaves = new Set(), writtenVersions = createWrittenVersions();
  const keptFiles = createKeptFiles({ folder: () => path.join(app.getPath('userData'), 'kept-files') });
  void keptFiles.clean().catch(() => {});
  // What is known of each file read: its name on disk, links followed and in its own capitals, and its permissions; both are asked for again once it is gone.
  const known = new Map(), placeOf = (project, relativePath) => `${project.id}\0${relativePath}`;
  // Whether the path of a file now gone still leads to the folder its name on disk is in: a folder link on the way can be gone too, or lead elsewhere.
  async function leadsThere(project, opened, relative) {
    if (relative === undefined || relative.toLowerCase() === opened.toLowerCase()) return true;
    const folderOf = file => fs.promises.realpath(path.dirname(path.join(project.path, file))).catch(() => null);
    const [here, there] = await Promise.all([folderOf(opened), folderOf(relative)]);
    return here !== null && here === there;
  }
  async function identify(project, relativePath) {
    const place = placeOf(project, relativePath), opened = editorPath(relativePath, false);
    if (project.kind !== 'ssh') try {
      const root = await fs.promises.realpath(project.path), file = await resolveProjectPath(project, relativePath);
      known.set(place, { relative: path.relative(root, file).split(path.sep).join('/'), mode: (await fs.promises.stat(file)).mode & 0o777 });
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      if (!await leadsThere(project, opened, known.get(place)?.relative)) known.delete(place);
    }
    const { relative, mode } = { relative: opened, ...known.get(place) };
    return { key: `${project.id}:${relative}`, relative, mode };
  }
  async function locate(id, relativePath) {
    const project = findProject(id);
    const location = { project, relative: relativePath };
    if (project.kind !== 'ssh' && isPageFile(relativePath)) return previewLocation(project, relativePath, project.path, previewResources.getProjects?.() || []);
    if (project.kind === 'ssh' && isPageFile(relativePath)) {
      const remote = remoteFor(id); await remote.ready;
      const root = remote.info?.root || project.path, normalized = relativePath.replace(/\\/g, '/');
      location.relative = path.posix.relative(root, path.posix.resolve(root, normalized));
      if (location.relative === '..' || location.relative.startsWith('../')) throw failure('SSH_OUTSIDE', SSH_OUTSIDE);
    }
    return location;
  }
  const withResource = (project, relative, preview) => ['image', 'html', 'markdown', 'video'].includes(preview.kind)
    ? { ...preview, ...previewResources.open(project, relative, preview.kind, preview.mimeType) } : preview;
  const isGone = (error, remote) => ['ENOENT', 'ENOTDIR', 'MISSING'].includes(error.code) || remote && /^\[Errno (2|20)\]/.test(error.message);
  async function readFile(id, relativePath, page = 0) {
    const project = findProject(id), remote = project.kind === 'ssh';
    // A file named in a result or a reply may have been deleted since.
    const told = error => { throw isGone(error, remote) ? new Error('这个文件已经不在了，可能被删除或改名。') : error; };
    const location = await locate(id, relativePath).catch(told);
    const { mode, ...preview } = await (remote ? inWords(remoteFor(id).request('preview', { path: location.relative, page }))
      : readProjectFile(location.project, location.relative, page)).catch(told);
    if (mode !== undefined) known.set(placeOf(project, relativePath), { mode });
    else if ('content' in preview) await identify(project, relativePath).catch(() => {});
    return withResource(location.project, location.relative, preview);
  }
  handle('project:file', readFile);
  // A file that cannot be looked at now (an SSH project not connected, a file held by another program) is unknown, not an error: it is asked again later.
  handle('project:file-state', async (id, relativePath, given) => {
    const remote = findProject(id).kind === 'ssh';
    try {
      const { project, relative } = await locate(id, relativePath), revision = await onDisk(findProject(id), relativePath, given);
      if (!remote) return { remote, state: await projectFileState(project, relative, revision) };
      const found = await remoteFor(id).request('stat', { path: relative });
      return { remote, state: !found.file ? 'missing' : found.revision === revision.split('#')[0] ? 'same' : 'changed' };
    } catch (error) {
      return { remote, state: isGone(error, remote) ? 'missing' : 'unknown' };
    }
  });
  handle('project:preview-close', id => previewResources.close(id));
  function fileKey(project, relativePath) {
    const normalized = editorPath(relativePath, project.kind !== 'ssh');
    if (!normalized) throw new Error('无效的项目文件路径。');
    return `${project.id}:${normalized}`;
  }
  // One write of a file at a time.
  async function writing(key, run) {
    if (fileSaves.has(key)) throw new Error('此文件正在保存，请稍候。');
    fileSaves.add(key);
    try { return await run(); } finally { fileSaves.delete(key); }
  }
  // Only tells whose text a version is, so it never fails the save it follows.
  const owned = (project, relativePath, { revision }) => identify(project, relativePath).then(({ key }) => keptFiles.owned(key, revision)).catch(() => {});
  async function saveFile(id, relativePath, pageIndex, given, content) {
    const project = findProject(id), key = fileKey(project, relativePath);
    if (typeof content !== 'string') throw new Error('此文件不支持文本编辑。');
    checkEditSize(Buffer.byteLength(content, 'utf8'));
    return writing(key, async () => {
      const find = () => onDisk(project, relativePath, given).catch(async error => { throw await refusal(project, relativePath, error); });
      const revision = isWritten(given) ? await find() : given;
      const save = async () => project.kind === 'ssh' ? saveRemoteFile(remoteFor(id), relativePath, pageIndex, revision, content)
        : saveProjectFile(project, relativePath, pageIndex, revision, content, fileOperations?.keepAccess);
      const preview = await save().catch(async error => {
        await identify(project, relativePath).then(({ key }) => keptFiles.unanswered(key, revision, content)).catch(() => {});
        throw error;
      });
      await owned(project, relativePath, preview);
      if (['html', 'markdown'].includes(preview.kind)) return { ...preview, ...previewResources.open(project, relativePath, preview.kind) };
      return preview;
    });
  }
  handle('project:save-file', saveFile);
  // A file changed elsewhere under unsaved text: the owner's answer to it. What an answer gives up is kept (kept-files.cjs).
  async function keptAt(project, relativePath) {
    await following.get(project.id);
    return diskAt(project, relativePath);
  }
  async function diskAt(project, relativePath) {
    const { key, relative, mode } = await identify(project, relativePath);
    // Each request takes the connection there is by then: after a drop, what became of a write is asked over the new one.
    return [key, project.kind === 'ssh' ? remoteDisk({ request: async (...args) => remoteFor(project.id).request(...args) }, relative, mode)
      : localDisk(project, relative, { mode, keepAccess: fileOperations?.keepAccess })];
  }
  // For each project, the kept versions on their way to a new name. Looking through a large folder for them never holds up its rename, only what asks for
  // versions and the next rename; and nothing that fails there undoes one.
  const following = new Map();
  async function keptFollow(id, relativePath, rename) {
    const project = findProject(id);
    await following.get(project.id);
    const was = await identify(project, relativePath).catch(() => null), renamed = await rename();
    const follow = async () => { const [is, disk] = await diskAt(project, renamed.path); if (was && was.key !== is) await keptFiles.follow(was.key, is, disk.below); };
    following.set(project.id, Promise.all([following.get(project.id), follow()]).catch(() => {}));
    return renamed;
  }
  // The revision to look for or write over: one a write left unread is what the file has now, if that still is what was written.
  const onDisk = (project, relativePath, revision) => writtenVersions(placeOf(project, relativePath), async () => (await keptAt(project, relativePath))[1], revision);
  const refusal = async (project, relativePath, error) => project.kind === 'ssh' ? plainRemoteError(error) : plainRefusal(error, project, relativePath);
  function keptWrite(id, relativePath, run) {
    const project = findProject(id);
    return writing(fileKey(project, relativePath), async () => {
      try { return await run(...await keptAt(project, relativePath)); } catch (error) { throw await refusal(project, relativePath, error); }
    });
  }
  // The text is in the file: a reading that fails after that is no failed save. What was written stands for it.
  async function readWritten(project, relativePath, text) {
    const { bytes, revision } = await writtenAs(text), preview = writtenPreview(relativePath, bytes, revision);
    preview.revision = await onDisk(project, relativePath, preview.revision).catch(() => preview.revision);
    return withResource(project, relativePath, preview);
  }
  handle('project:file-overwrite', async (id, relativePath, revision, text) => {
    const project = findProject(id);
    const result = await keptWrite(id, relativePath, (key, disk) => keptFiles.overwrite(key, disk, revision, text));
    if (result.changed) return result;
    return { preview: await readFile(id, relativePath).catch(() => readWritten(project, relativePath, text)) };
  });
  handle('project:file-restore', (id, relativePath, revision, version) => keptWrite(id, relativePath,
    async (key, disk) => keptFiles.restore(key, disk, await onDisk(findProject(id), relativePath, revision), version)));
  handle('project:file-keep', (id, relativePath, text) => keptWrite(id, relativePath, key => keptFiles.keepText(key, text)));
  handle('project:file-kept', async (id, relativePath) => {
    const [key, disk] = await keptAt(findProject(id), relativePath);
    // A server's helper of an earlier version knows no leftovers.
    await keptFiles.takeLeftovers(key, disk).catch(() => {});
    return keptFiles.offered(key, disk);
  });
  handle('project:file-find', (id, relativePath, search) => {
    const project = findProject(id);
    if (project.kind === 'ssh') throw new Error('服务器上的文件只能在当前段里查找，请翻页后再查。');
    return findInFile(project, relativePath, search);
  });
  return keptFollow;
}

function registerFileLinks({ handle, findProject, remoteFor, shell, openOutside }) {
  // What a link in a project names, opening nothing: a web address, or a file or folder of the project (an SSH project's
  // on that computer) with its full path there (absolute).
  async function locateLink(id, target) {
    const project = findProject(id);
    if (project.kind === 'ssh' && !/^(https?:\/\/|www\.)/i.test(target)) {
      const remote = remoteFor(id); await remote.ready;
      let value = String(target);
      if (/^file:\/\//i.test(value)) value = decodeURIComponent(new URL(value).pathname);
      else if (/^[a-z][a-z\d+.-]*:/i.test(value) && !FILE_POSITION.test(value)) throw new Error('只支持网页链接和远程项目内文件。');
      const file = withoutPosition(value);
      for (const candidate of new Set([value, file])) {
        const relative = path.posix.relative(remote.info.root, path.posix.resolve(remote.info.root, candidate));
        if (relative === '..' || relative.startsWith('../')) throw new Error('该链接指向远程项目目录之外。');
        try {
          const stat = await remote.request('stat', { path: relative });
          const found = stat.directory ? (stat.realPath === '.' ? '' : stat.realPath) : relative;
          return { kind: stat.directory ? 'directory' : 'file', path: found, absolute: path.posix.join(remote.info.root, found) };
        } catch (error) { if (candidate === file) throw error; }
      }
    }
    const link = await resolveTerminalLink(project, target);
    if (link.kind === 'external') return link;
    if (link.kind === 'file') return { ...link, absolute: path.resolve(project.path, link.path) };
    const root = await fs.promises.realpath(project.path);
    return { ...link, path: path.relative(root, link.path).split(path.sep).join('/'), absolute: link.path };
  }
  async function openProjectLink(id, target) {
    const { absolute, ...link } = await locateLink(id, target);
    if (link.kind === 'external') { await openOutside(link.url); return { kind: 'external' }; }
    return link;
  }
  handle('project:open-link', openProjectLink);
  // The full path of the file or folder a link names, for a reply link's 复制路径; null for a web address.
  handle('project:link-path', async (id, target) => (await locateLink(id, target)).absolute ?? null);
  async function openVideo(id, relativePath) {
    const project = findProject(id);
    if (project.kind === 'ssh') throw new Error('远程视频请使用内置播放器，或先下载到本机再用系统播放器打开。');
    const resolved = await resolveProjectPath(project, relativePath);
    if (!VIDEO_TYPES[path.extname(resolved).toLowerCase()] || !(await fs.promises.stat(resolved)).isFile()) throw new Error('请选择一个视频文件。');
    await openOutside(resolved);
  }
  handle('project:open-video', openVideo);
  async function revealProject(id) {
    const project = findProject(id);
    if (project.kind === 'ssh') return { kind: 'directory', path: '' };
    await openOutside(project.path);
    return { kind: 'external' };
  }
  handle('project:reveal', revealProject);
  // This computer's file manager at an item's place, the item selected; the project root opens as the folder itself.
  async function revealEntry(id, relativePath) {
    const project = findProject(id);
    if (project.kind === 'ssh') throw new Error('远程项目的文件在服务器上，本机没有它的位置。');
    if (!relativePath) { await openOutside(project.path); return; }
    shell.showItemInFolder(await resolveProjectPath(project, relativePath));
  }
  handle('project:reveal-entry', revealEntry);
  handle('project:reveal-path', async (id, target) => {
    if (typeof id !== 'string' || !id || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) throw new Error('无效的项目。');
    if (typeof target !== 'string' || !target.trim() || target.length > 4096 || /[\x00-\x1f\x7f]/.test(target)) throw new Error('无效的链接。');
    const project = findProject(id);
    if (project.kind === 'ssh') throw new Error('远程项目的文件在服务器上，本机没有它的位置。');
    const entry = await resolveRevealPath(project, target);
    if (entry.directory) await openOutside(entry.path);
    else shell.showItemInFolder(entry.path);
  });
}

module.exports = { registerFilesIpc };
