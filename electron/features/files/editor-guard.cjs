function editorPath(value, local = true, platform = process.platform) {
  if (typeof value !== 'string') return '';
  const slash = value.replaceAll('\\', '/');
  const leading = slash.startsWith('/') ? '/' : '';
  const normalized = leading + slash.split('/').filter(part => part && part !== '.').join('/');
  return local && platform === 'win32' ? normalized.toLowerCase() : normalized;
}

const GIVE_UP_MS = 60000;

// One thing the page may hold unsaved: whether it does, and the one question about letting it go, sent on `channel` and answered by its id.
// withdraw: tells the page that nobody waits for its answer any more.
function createQuestion({ getWindow, showWindow, send, randomUUID }, channel, withdraw = () => {}) {
  let dirty = false, request = null;
  function ask() {
    const window = getWindow();
    if (!dirty || !window || window.isDestroyed()) return Promise.resolve(true);
    if (request) return request.promise;
    showWindow();
    const id = randomUUID(), { promise, resolve } = Promise.withResolvers();
    const settle = accepted => { if (request?.id !== id) return; clearTimeout(timer); request = null; resolve(accepted); };
    const timer = setTimeout(() => { settle(false); withdraw(); }, GIVE_UP_MS);
    timer.unref?.();
    request = { id, promise, settle };
    try {
      send(channel, id);
    } catch (error) {
      settle(false);
      throw error;
    }
    return promise;
  }
  return {
    ask, isDirty: () => dirty, mark: value => { dirty = value === true; },
    answer: (id, accepted) => { if (request?.id === id) request.settle(accepted === true); },
    reset() { dirty = false; request?.settle(true); },
  };
}

// The open file, asked about wherever it would go, and the team dialog's changes, asked about only as the app itself goes.
function createEditorGuard({ getWindow, showWindow, send, randomUUID, dialog, t, platform = process.platform }) {
  const page = { getWindow, showWindow, send, randomUUID };
  const file = createQuestion(page, 'editor:request-close'), team = createQuestion(page, 'team:request-close', () => send('team:request-close', null));
  let editorFile = null;

  // A crashed or reloaded page has no editor and no team dialog left: nothing unsaved remains, and a close it was asked about may go ahead.
  function resetEditor() {
    editorFile = null;
    file.reset();
    team.reset();
  }

  function affectsEditor(id, paths, local = false) {
    if (!file.isDirty() || editorFile?.id !== id) return false;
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
    listen('editor:dirty', (value, id, filename) => {
      file.mark(value);
      editorFile = file.isDirty() && typeof id === 'string' && typeof filename === 'string' ? { id, path: filename } : null;
    });
    listen('team:dirty', team.mark);
    listen('editor:close-result', (id, accepted) => { file.answer(id, accepted); team.answer(id, accepted); });
  }
  return { allowEditorClose: file.ask, allowTeamClose: team.ask, affectsEditor, getEditorFile: () => editorFile, registerEditorIpc, resetEditor };
}

module.exports = { createEditorGuard, editorPath };
