const fsp = require('node:fs/promises');
const path = require('node:path');
const { sanitizeProjectSvg } = require('../../project-svg.cjs');
const { CODEX_PERMISSIONS, VOICE_HOTWORDS_MAX, VOICE_GPU_MODES, VOICE_CORRECTORS } = require('../../state.cjs');
const { AGY_PERMISSIONS } = require('../../agy-permissions.mjs');
const { CLAUDE_PERMISSIONS } = require('../../claude-permissions.mjs');

const RECENT_ACCESS_TIMEOUT = 1500;
const RECENT_ACCESS_CONCURRENCY = 4;
const NAMED_FAILURES = 3;

async function pathExists(target, access, timeoutMs) {
  if (typeof target !== 'string' || !target) return false;
  let timer;
  try {
    const check = (async () => { await access(target); return true; })().catch(() => false);
    return await Promise.race([
      check,
      new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); timer.unref?.(); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The folders that were not added and why: the first few by name, the rest as a number.
function failedFolders(failures, t) {
  const lines = failures.slice(0, NAMED_FAILURES).map(({ folder, error }) => `“${path.basename(folder) || folder}” ${t(String(error?.message || error))}`);
  if (failures.length > NAMED_FAILURES) lines.push(t('+{count} 个', { count: failures.length - NAMED_FAILURES }));
  return { message: t('{count} 个文件夹没有添加', { count: failures.length }), detail: lines.join('\n') };
}

function registerWorkspaceIpc({
  handle, publicState, dialog, getWindow, t, takeLaunchProject, projectLocator = () => folder => folder, addProject, getRecentProjects,
  access = fsp.access, accessTimeout = RECENT_ACCESS_TIMEOUT, accessConcurrency = RECENT_ACCESS_CONCURRENCY,
  getRecentEntry, forgetRecent, clearHistory, getRecentSSH, forgetRecentSSH, clearSSHHistory, reorderTerminals,
  getEditorFile, allowEditorClose, confirmTerminalClose, disposeProjectTerminals, findProject, closeProjectPreviews,
  removeProject, forgetBranch, broadcast, acknowledgeProject, reorderProjects, setProjectImage,
  listProjectImageCandidates, getSettings, updateStoreSettings, clearRestorePlans, chooseVoiceModel, projectData,
}) {
  // Adds a local folder as a project; an already open folder just returns its id. Its card then offers Claude Code
  // and Codex (new or continuing), so no terminal is opened before one is chosen. locate: made as the folder was asked for;
  // one whose project was removed since is not added, and has no id.
  async function addLocalProject(locate, folder, name) {
    return addProject(await locate(folder), name).project?.id;
  }

  handle('workspace:state', publicState);
  // The project an `agentrix` command opened Agentrix with, given once to the window that asks after loading.
  handle('workspace:launch-project', takeLaunchProject);
  handle('workspace:add', async () => {
    const result = await dialog.showOpenDialog(getWindow(), { title: t('添加项目文件夹（可多选）'), properties: ['openDirectory', 'multiSelections'] });
    if (result.canceled) return [];
    // Each folder is saved independently: one that fails holds up none of the others.
    const ids = [], failures = [], locate = projectLocator();
    for (const folder of result.filePaths) {
      try {
        const id = await addLocalProject(locate, folder);
        if (id) ids.push(id);
      } catch (error) { failures.push({ folder, error }); }
    }
    if (ids.length) broadcast();
    if (!failures.length) return ids;
    if (result.filePaths.length === 1) throw failures[0].error;
    const { message, detail } = failedFolders(failures, t);
    if (!ids.length) throw new Error(`${message}\n${detail}`);
    // An answer is either the ids or an error: with some folders added it is their ids, and the failed ones are told here.
    await dialog.showMessageBox(getWindow(), { type: 'warning', title: t('添加项目'), message, detail });
    return ids;
  });
  async function recentProjects() {
    const items = getRecentProjects();
    const results = new Array(items.length);
    const limit = Math.max(1, accessConcurrency);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        const item = items[index];
        results[index] = { ...item, exists: await pathExists(item.path, access, accessTimeout) };
      }
    });
    await Promise.all(workers);
    return results;
  }
  handle('workspace:recent', recentProjects);
  // Only folders already in the history can be reopened this way; anything else goes through the folder picker.
  handle('workspace:add-recent', async folder => {
    const locate = projectLocator(), entry = getRecentEntry(folder);
    if (!entry) throw new Error('这个项目不在最近列表里，请重新选择文件夹。');
    if (!await pathExists(entry.path, access, accessTimeout)) throw new Error('文件夹已不存在，可以把它从最近列表中删除。');
    const id = await addLocalProject(locate, entry.path, entry.name); broadcast(); return id ?? '';
  });
  handle('workspace:forget-recent', folder => { forgetRecent(folder); return recentProjects(); });
  handle('workspace:clear-recent', () => { clearHistory(); return recentProjects(); });
  // SSH connections once opened: added again through the SSH form's own path, which connects and signs in.
  handle('workspace:recent-ssh', () => getRecentSSH());
  handle('workspace:forget-recent-ssh', (host, folder) => { forgetRecentSSH(String(host), String(folder)); return getRecentSSH(); });
  handle('workspace:clear-recent-ssh', () => { clearSSHHistory(); return getRecentSSH(); });
  handle('workspace:remove', async id => {
    const project = findProject(id);
    if (!await confirmTerminalClose(project.id, '移除', true, () => projectData?.exists(project) === true)) return false;
    // Last: an answer here lets go of unsaved text, which a removal taken back afterwards would have lost.
    if (getEditorFile()?.id === project.id && !await allowEditorClose()) return false;
    const target = findProject(project.id);
    // Looked at only now, so a folder made while a question stood open goes too.
    const data = projectData?.exists(target) ? projectData.leave(target) : null;
    try {
      try { disposeProjectTerminals(target); closeProjectPreviews(target.id); removeProject(target.id); }
      catch (error) { data?.keep(); throw error; }
      void data?.removed();
      forgetBranch(target.id); return true;
    } finally { broadcast(); }
  });
  handle('workspace:acknowledge', id => { findProject(id); if (acknowledgeProject(id)) broadcast(); });
  handle('workspace:reorder', ids => { reorderProjects(ids); broadcast(); });
  handle('workspace:set-project-image', (id, image, mode) => {
    // Uploads arrive as original SVG bytes. The store independently accepts only the canonical result.
    if (typeof image === 'string' && image.startsWith('data:image/svg+xml;')) image = sanitizeProjectSvg(image) || image;
    setProjectImage(id, image, mode); broadcast();
  });
  handle('workspace:project-image-candidates', id => {
    const project = findProject(id);
    return project.kind === 'ssh' ? { candidates: [], unavailable: 'ssh' } : listProjectImageCandidates(project.path);
  });
  handle('workspace:reorder-terminals', (projectId, ids) => { reorderTerminals(projectId, ids); broadcast(); });
  function updateSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效的设置。');
    if (Object.hasOwn(patch, 'updateChannel') || Object.hasOwn(patch, 'betaAgreement')) throw new Error('请在“关于”页面切换更新通道。');
    // The store would turn an unknown value into 'full', the most permissive choice: a bad write is refused instead.
    if (Object.hasOwn(patch, 'codexPermissions') && !CODEX_PERMISSIONS.includes(patch.codexPermissions)) throw new Error('无效的 Codex 权限设置。');
    if (Object.hasOwn(patch, 'agyPermissions') && !AGY_PERMISSIONS.includes(patch.agyPermissions)) throw new Error('无效的 Antigravity CLI 权限设置。');
    if (Object.hasOwn(patch, 'claudePermissions') && !CLAUDE_PERMISSIONS.includes(patch.claudePermissions)) throw new Error('无效的 Claude Code 权限设置。');
    if (Object.hasOwn(patch, 'voiceGpuMode') && !VOICE_GPU_MODES.includes(patch.voiceGpuMode)) throw new Error('无效的语音显卡加速设置。');
    if (Object.hasOwn(patch, 'voiceCorrector') && !VOICE_CORRECTORS.includes(patch.voiceCorrector)) throw new Error('无效的语音纠错模型设置。');
    if (Object.hasOwn(patch, 'voiceHotwords')) {
      if (typeof patch.voiceHotwords !== 'string') throw new Error('无效的设置。');
      if (patch.voiceHotwords.trim().length > VOICE_HOTWORDS_MAX) throw new Error('自定义热词最多 500 个字符。');
    }
    updateStoreSettings(patch); broadcast();
    if (patch.restoreSessions === false) clearRestorePlans();
    chooseVoiceModel(getSettings().voiceModel);
  }
  handle('workspace:settings', updateSettings);
}

module.exports = { registerWorkspaceIpc };
