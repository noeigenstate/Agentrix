function editorPath(value, local = true, platform = process.platform) {
  if (typeof value !== 'string') return '';
  const slash = value.replaceAll('\\', '/');
  const leading = slash.startsWith('/') ? '/' : '';
  const normalized = leading + slash.split('/').filter(part => part && part !== '.').join('/');
  return local && platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function createEditorGuard({ getWindow, showWindow, send, randomUUID, dialog, t, platform = process.platform }) {
  let editorDirty = false, editorCloseRequest = null, editorFile = null;
  function allowEditorClose() {
    const window = getWindow();
    if (!editorDirty || !window || window.isDestroyed()) return Promise.resolve(true);
    if (editorCloseRequest) return editorCloseRequest.promise;
    showWindow();
    const id = randomUUID();
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const timer = setTimeout(() => { if (editorCloseRequest?.id === id) { editorCloseRequest = null; resolve(false); } }, 60000);
    timer.unref?.();
    editorCloseRequest = { id, promise, resolve: accepted => { clearTimeout(timer); editorCloseRequest = null; resolve(accepted); } };
    try {
      send('editor:request-close', id);
    } catch (error) {
      if (editorCloseRequest?.id === id) editorCloseRequest.resolve(false);
      throw error;
    }
    return promise;
  }

  // A crashed or reloaded page has no editor left: nothing unsaved remains, and a close it was asked about may go ahead.
  function resetEditor() {
    editorDirty = false;
    editorFile = null;
    editorCloseRequest?.resolve(true);
  }

  function affectsEditor(id, paths, local = false) {
    if (!editorDirty || editorFile?.id !== id) return false;
    const current = editorPath(editorFile.path, local, platform);
    if (!current) return false;
    return paths.some(value => {
      if (typeof value !== 'string') return false;
      const candidate = editorPath(value, local, platform);
      if (!candidate) return false;
      return candidate === '/' ? current.startsWith('/') : current === candidate || current.startsWith(candidate + '/');
    });
  }

  function registerEditorIpc({ handle, listen }) {
    handle('editor:confirm-close', async filename => {
      const result = await dialog.showMessageBox(getWindow(), { type: 'question', title: t('未保存的修改'), message: t('保存对“{name}”的修改？', { name: String(filename).slice(0, 500) }),
        buttons: [t('保存'), t('不保存'), t('取消')], defaultId: 0, cancelId: 2 });
      return ['save', 'discard', 'cancel'][result.response] || 'cancel';
    });
    listen('editor:dirty', (value, id, filename) => { editorDirty = value === true; editorFile = editorDirty && typeof id === 'string' && typeof filename === 'string' ? { id, path: filename } : null; });
    listen('editor:close-result', (id, accepted) => { if (editorCloseRequest?.id === id) editorCloseRequest.resolve(accepted === true); });
  }
  return { allowEditorClose, affectsEditor, getEditorFile: () => editorFile, registerEditorIpc, resetEditor };
}

module.exports = { createEditorGuard, editorPath };
