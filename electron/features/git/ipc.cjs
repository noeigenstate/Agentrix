const fs = require('node:fs');
const path = require('node:path');
const { isRenamePatch, parsePatchPaths } = require('../../project-git.cjs');
const { gitRefsSignature, gitShallowSignature } = require('./runtime.cjs');

const SHA_RE = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const MAX_HISTORY_CACHE = 64, MAX_FILES_CACHE = 128;

function repoTargetKey(project) {
  if (project.kind === 'ssh') return `ssh\0${project.id}\0${project.path ?? ''}`;
  let resolved = path.resolve(project.path || '');
  try { resolved = fs.realpathSync.native(resolved); } catch {}
  return 'local\0' + (process.platform === 'win32' ? resolved.toLowerCase() : resolved);
}

function lruSet(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

const recycle = file => require('electron').shell.trashItem(file);

function registerGitIpc({ handle, findProject, projectGit, setBranch, affectsEditor, getEditorFile, allowEditorClose, getWindow, dialog, t, trash = recycle }) {
  const inFlight = new Map(), historyCache = new Map(), filesCache = new Map(), statusReads = new Map();
  // Answers from the cache while the repository's signature stays the same; without one (SSH, special layouts) every request reads.
  const readCached = async ({ cache, limit, signature, field }, project, action, value) => {
    const read = () => projectGit.read(project, action, value);
    const sig = project.kind !== 'ssh' && project.path ? await signature(project.path) : null;
    if (!sig) return read();
    const key = `${repoTargetKey(project)}\0${value}`, cached = cache.get(key);
    if (cached?.sig === sig) return cached.value;
    // projectGit joins a read already running, so one begun under another signature is waited for: its answer may lack the change.
    const shareKey = `${action}\0${key}`, active = inFlight.get(shareKey);
    if (active?.sig === sig) return active.run;
    if (active) {
      await active.run.catch(() => {});
      return readCached({ cache, limit, signature, field }, project, action, value);
    }
    const run = (async () => {
      const result = await read();
      if (result?.[field] && await signature(project.path) === sig) lruSet(cache, key, { sig, value: result }, limit);
      return result;
    })().finally(() => inFlight.delete(shareKey));
    inFlight.set(shareKey, { sig, run });
    return run;
  };
  // A running read may have missed the change a request is about, so later requests share one read that starts after it.
  const readStatus = project => {
    const key = repoTargetKey(project), reads = statusReads.get(key) ?? { running: null, next: null };
    if (reads.next) return reads.next;
    statusReads.set(key, reads);
    return reads.next = (async () => {
      await reads.running?.done;
      reads.next = null;
      const task = projectGit.read(project, 'status'), read = reads.running = { stale: false, done: task.catch(() => {}) };
      try {
        const status = await task;
        if (!read.stale) return status;
      } finally {
        reads.running = null;
        if (!reads.next) statusReads.delete(key);
      }
      return readStatus(project);
    })();
  };
  handle('project:git-status', async id => {
    const status = await readStatus(findProject(id));
    setBranch(id, status.repository ? status.detached ? `HEAD ${status.head.slice(0, 8)}` : status.branch : '');
    return status;
  });
  handle('project:git-history', (id, offset = 0) => readCached(
    { cache: historyCache, limit: MAX_HISTORY_CACHE, signature: gitRefsSignature, field: 'commits' }, findProject(id), 'history', offset));
  handle('project:git-files', (id, hash) => {
    const project = findProject(id);
    if (typeof hash !== 'string' || !SHA_RE.test(hash)) return projectGit.read(project, 'files', hash);
    return readCached({ cache: filesCache, limit: MAX_FILES_CACHE, signature: gitShallowSignature, field: 'files' }, project, 'files', hash);
  });
  // The changes of one file as hunks; staged compares the index with HEAD, otherwise the working tree with the index.
  handle('project:git-diff', (id, relative, options = {}) => projectGit.read(findProject(id), 'diff', { path: relative, staged: options?.staged === true, untracked: options?.untracked === true }));
  // Another project can be a subfolder of the same repository, so every running read is made again after a step.
  const staleReads = () => { for (const { running } of statusReads.values()) if (running) running.stale = true; };
  // Stages a conflicted file, or its deletion, and leaves the merge to the owner. Markers left in the file are asked about first,
  // and again when the file changed meanwhile: a yes stands only for the content the question was about.
  const resolveConflicted = async (id, relative, remove) => {
    const step = async agreed => {
      const project = findProject(id);
      if (affectsEditor(project.id, [relative], project.kind !== 'ssh')) throw new Error('这个文件有未保存的修改，请先保存，再标为已解决。');
      return projectGit.read(project, 'resolve', { path: relative, remove, agreed });
    };
    try {
      let result = await step(), changed = '';
      while (result.question) {
        const { markers, content } = result.question, name = relative.slice(0, 500);
        const answer = await dialog.showMessageBox(getWindow(), { type: 'warning', title: t('标为已解决'),
          message: markers ? t('“{name}”里还有 {count} 行冲突标记，仍要标为已解决吗？', { name, count: markers })
            : t('“{name}”里现在没有冲突标记了，要标为已解决吗？', { name }),
          detail: changed + (markers ? t('以 <<<<<<<、======= 或 >>>>>>> 开头的行会原样进入提交。') : ''),
          buttons: [t('取消'), markers ? t('仍然标为已解决') : t('标为已解决')], defaultId: 0, cancelId: 0 });
        if (answer.response !== 1) return { applied: false };
        result = await step(content);
        changed = t('刚才询问时这个文件又改动了，请按现在的内容重新确认。') + '\n';
      }
      return { applied: result.applied };
    } finally { staleReads(); }
  };
  // Keeps (stages) or undoes (reverse) a hunk's patch; an editor holding the file must agree first.
  // options.binary: the patch only names a binary file, whose whole change this is. { outdated: true }: the file has changed since the patch was read; nothing was done.
  // options.resolve, instead of a patch: 'add' or 'remove' takes the conflicted file at options.path out of the merge's conflicts.
  handle('project:git-apply', async (id, patch, options = {}) => {
    if (options?.resolve === 'add' || options?.resolve === 'remove') return resolveConflicted(id, options.path, options.resolve === 'remove');
    const relative = typeof options?.path === 'string' ? options.path : '';
    let project = findProject(id);
    const editorMayAffect = typeof getEditorFile !== 'function' || getEditorFile()?.id === project.id;
    const targets = !editorMayAffect
      ? []
      : relative && !isRenamePatch(patch)
        ? [relative]
        : typeof projectGit.patchTarget === 'function'
          ? await projectGit.patchTarget(project, patch)
          : parsePatchPaths(patch);
    if (targets.length && affectsEditor(project.id, targets, project.kind !== 'ssh')) {
      if (!await allowEditorClose()) return { applied: false };
      project = findProject(id);
    }
    try {
      return await projectGit.read(project, 'apply', { path: options?.path, patch, reverse: options?.reverse === true, cached: options?.cached === true,
        ...(options?.binary === true && { binary: true, trash }) });
    } catch (error) {
      if (error.code === 'OUTDATED') return { applied: false, outdated: true };
      throw error;
    } finally { staleReads(); }
  });
  // count 0: a binary file, which is decided as a whole and, when Git holds no version of it, goes to the recycle bin.
  handle('project:git-confirm-revert', async (id, relative, count, deletes) => {
    findProject(id);
    const name = String(relative).slice(0, 500);
    // Reverting a file Git holds no earlier version of takes it off the disk.
    if (deletes === true) {
      const answer = await dialog.showMessageBox(getWindow(), { type: 'warning', title: t('还原更改'), message: t('还原会从磁盘删除“{name}”，要删除吗？', { name }),
        detail: count === 0 ? t('本地文件会移入回收站。') : t('Git 里没有这个文件以前的版本，删除后无法找回。'), buttons: [t('取消'), t('删除这个文件')], defaultId: 0, cancelId: 0 });
      return answer.response === 1;
    }
    const result = await dialog.showMessageBox(getWindow(), { type: 'question', title: t('还原更改'), message: count > 1 ? t('还原“{name}”的 {count} 处更改？', { name, count }) : t('还原“{name}”的这处更改？', { name }),
      detail: t('工作区里的这些修改会被丢弃，无法撤销。'), buttons: [t('取消'), t('还原')], defaultId: 0, cancelId: 0 });
    return result.response === 1;
  });
}

module.exports = { registerGitIpc };
