const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { createTypedDrafts } = require('./typed-drafts.cjs');
const { projectTerminalIds } = require('./public-state.cjs');
const { restartPane } = require('./terminal-lifecycle.cjs');

function registerApplicationIpc(host) {
  const { createIpcAdapter, ipcMain, devUrl, t, report, registerRoutingIpc, routing, dialog, store,
    registerAgentsIpc, agents, shell, openOutside, sessions, findProject, dashboard, interventions,
    registerSshIpc, getSSHInfo, sshAuth, startTerminal, startupErrors, broadcast, registerUpdatesIpc, updateManager, updateStoreSettings,
    allowEditorClose, liveTerminalCount, endingNotes, registerFilesIpc, remoteFor, fileOperations, clipboardWrites, clipboard, previewResources, affectsEditor,
    send, registerGitIpc, projectGit, setBranch, registerVoiceIpc, voiceManager, registerEditorIpc, registerNativeIpc, registerClipboardIpc, registerWindowIpc, requestQuit } = host;
  const decisions = ownerDecisionsOf(sessions);
  decisions?.bindHost(host);
  host.roomHost?.setOwnerDecisionObserver?.({
    observe: (project, terminalId, info) => decisions?.observe(project, terminalId, info),
    clear: (terminalId, { withLead = true } = {}) => decisions?.clear(terminalId, { rolesOnly: !withLead }),
  });
  const { handle, listen } = createIpcAdapter({ ipcMain, getWindow: () => host.window, devUrl, t, report });
  host.registerMemoryIpc?.({ handle, findProject, openProjectMemory: host.openProjectMemory, broadcast });
  if (host.rooms) handle('room:history', host.rooms.history);
  if (host.roomHost) {
    handle('room:members', host.roomHost.members);
    handle('room:send', host.roomHost.send);
    handle('room:withdraw', host.roomHost.withdraw);
    handle('room:stop-and-resume', host.roomHost.stopAndResume);
    handle('room:entries', host.roomHost.entries);
  }
  registerNativeRequests(host, handle);
  if (host.waitStuckRole) handle('agents:wait-stuck-role', host.waitStuckRole);
  registerTitlebarState(host, listen);
  registerRoutingIpc({ handle, routing, memberPresence: host.memberPresence });
  registerAgentsIpc({ handle, agents, openExternal: openOutside, getSession: id => sessions.get(id), findProject,
    gradeDelivery: (grade, project, session) => {
      dashboard.grade(grade, project, session);
      host.recordGrade?.(grade, project, session);
    },
    // The legacy reply IPC remains inert; no planner relay requests are emitted.
    interventions, relayResult() {} });
  registerCallFile(host, handle);
  registerSshIpc({ handle, getSSHInfo, sshAuth, addSSH: input => store.addSSH(input), hasSession: id => sessions.has(id), getSession: id => sessions.get(id),
    startTerminal, setStartupError: (id, message) => startupErrors.set(id, message), broadcast });
  host.updatesIpc = registerUpdatesIpc({ handle, updateManager, updateSettings: patch => { updateStoreSettings(patch); broadcast(); },
    openExternal: openOutside, getWindow: () => host.window, dialog, t,
    allowEditorClose, liveTerminalCount, endingNotes, runningWork: () => runningWork(host), setQuitting: value => { host.quitting = value; } });
  registerAppWorkspace(host, handle);
  host.filesIpc = registerFilesIpc({ handle, listen, findProject, remoteFor, fileOperations, clipboardWrites, clipboard, previewResources, affectsEditor, allowEditorClose, shell, openOutside,
    getActiveFileTree: () => host.activeFileTree, setActiveFileTree: value => { host.activeFileTree = value; }, setActiveTerminal: value => { host.activeTerminal = value; }, send });
  registerGitIpc({ handle, findProject, projectGit,
    setBranch: (id, branch) => { setBranch(id, branch); if (branch) host.syncProjectCommits?.(store.findTerminal(id)?.project); },
    affectsEditor, getEditorFile: host.getEditorFile, allowEditorClose, getWindow: () => host.window, dialog, t });
  host.voiceSegments = registerVoiceIpc({ handle, voiceManager, findProject, getSettings: () => store.settings, send })?.segments;
  registerEditorIpc({ handle, listen });
  registerReadingIpc(host, handle);
  registerNativeIpc({ handle });
  if (host.typedDrafts) {
    handle('drafts:typed', host.typedDrafts.all);
    listen('drafts:keep', host.typedDrafts.keep);
  }
  registerAppTerminal(host, { handle, listen });
  registerClipboardIpc({ handle, clipboardWrites, clipboard });
  registerWindowIpc({ handle, listen, getWindow: () => host.window, requestQuit });
}

// Electron allows one handler per channel. Keep the sender check in place while the native service recovers.
function registerNativeRequests(host, handle) {
  const live = new Map();
  host.registerUnavailableNative((name, fallback) => {
    if (name === 'native:start' || name === 'native:resume') return handle(name, fallback);
    handle(name, (...args) => {
      if (!live.size) host.nativeSessions?.register?.((channel, fn) => live.set(channel, fn));
      return (live.get(name) ?? fallback)(...args);
    });
  });
}

function registerCallFile(host, handle) {
  const { store, sessions, AgentCalls } = host;
  handle('agents:callFile', (terminalId, callId, kind) => {
    if (typeof terminalId !== 'string' || !terminalId || terminalId.length > 160) return { ok: false, code: 'refused' };
    if (store.findTerminal(terminalId)?.project.kind !== 'local') return { ok: false, code: 'unavailable' };
    return AgentCalls.forTerminal(sessions, terminalId)?.callFile(callId, kind) ?? { ok: false, code: 'unavailable' };
  });
}

function registerTitlebarState(host, listen) {
  if ((host.process || process).platform === 'darwin') listen('titlebar:state', state => host.macTitlebar?.update(state));
}

function removeProject({ projectAccounts, codexAccounts, clearDispatchAccount, store, ciWatch, sessions, nativeSessions, releaseProjectMemory }, id) {
  const leaving = store.projects?.find(project => project.id === id);
  ciWatch?.cancelProject(id);
  ownerDecisionsOf(sessions)?.clearProject(leaving, true);
  projectAccounts.close(id);
  codexAccounts.closeProject(id);
  clearDispatchAccount(id);
  nativeSessions?.forgetProject?.(id);
  store.remove(id);
  // The memory thread lets go of the project's database connections and file watches; opening the project again opens them anew.
  if (leaving) void releaseProjectMemory?.(leaving);
}

function registerAppWorkspace(host, handle) {
  const { registerWorkspaceIpc, publicState, dialog, t, store, projectImageAuto, fs, getEditorFile, allowEditorClose,
    confirmTerminalClose, disposeProjectTerminals, findProject, previewResources,
    forgetBranch, broadcast, reorderTerminals, projectImageCandidates, updateStoreSettings, restorePlans, voiceManager, takeLaunchProject, projectData } = host;
  registerWorkspaceIpc({ handle, publicState, dialog, getWindow: () => host.window, t, takeLaunchProject, addProject: (folder, name) => {
    const added = store.add(folder, name); projectImageAuto.enqueue(added.project); return added;
  }, getRecentProjects: () => store.recentProjects(), getRecentSSH: () => store.recentSSH(),
    forgetRecentSSH: (host, folder) => store.forgetSSH(host, folder), clearSSHHistory: () => store.clearSSHHistory(), existsSync: fs.existsSync,
    getRecentEntry: folder => store.recentEntry(folder), forgetRecent: folder => store.forget(folder), clearHistory: () => store.clearHistory(),
    getEditorFile, allowEditorClose, confirmTerminalClose, disposeProjectTerminals, findProject, closeProjectPreviews: id => previewResources.closeProject(id),
    removeProject: id => removeProject(host, id), projectData,
    forgetBranch, broadcast, acknowledgeProject: id => store.acknowledge(id), reorderProjects: ids => store.reorderProjects(ids), reorderTerminals,
    setProjectImage: (id, image, mode) => {
      store.setProjectImage(id, image, mode);
      if (mode === 'auto' && !image) projectImageAuto.enqueue(store.projects.find(project => project.id === id));
    },
    listProjectImageCandidates: folder => projectImageCandidates(folder, 6),
    getSettings: () => store.settings, updateStoreSettings,
    clearRestorePlans: () => restorePlans.clear(), chooseVoiceModel: model => { voiceManager.configure(store.settings); voiceManager.choose(model); } });
}

function registerReadingIpc(host, handle) {
  const { fileCard, findProject, folderOf, remoteImage, remoteFor, registerImageIpc, app, sessions, clipboard,
    nativeImage, isGeneratedImage, documentText, previewResources } = host;
  // A new project's card offers Claude Code and Codex, fresh or continuing this folder's latest conversation.
  handle('project:card', (id, file) => fileCard(findProject(id), file, folderOf(id)));
  const remoteProjectImage = (id, file) => remoteImage(remoteFor(id), file);
  registerImageIpc({ handle, app, findProject, getSession: id => sessions.get(id), clipboard, nativeImage, isGeneratedImage, remoteImage: remoteProjectImage });
  registerImageSave(host, handle, remoteProjectImage);
  // A Markdown file an agent wrote outside the project (its memory, a note in a temporary folder), whole, for its popup:
  // only Markdown, read where the project is (this computer, or the SSH computer through its worker).
  handle('agent:document', (id, file) => documentText(previewResources, findProject(id), file));
}

function registerImageSave(host, handle, remoteProjectImage) {
  const { findProject, isGeneratedImage, fs, dialog, saveDialogOptions, app, t, saveTarget } = host;
  // The result card's 「保存图片」: a copy of the picture Codex generated, to where the reader picks. Null when the dialog is
  // dismissed. A picture an SSH project's agent drew is read back over its connection first, as for showing it.
  handle('agent:saveImageAs', async (file, projectId) => {
    const remote = typeof projectId === 'string' && findProject(projectId).kind === 'ssh';
    const localFile = !remote && (typeof fs.promises?.stat === 'function'
      ? (await fs.promises.stat(file).catch(() => null))?.isFile()
      : fs.statSync(file, { throwIfNoEntry: false })?.isFile());
    if (!isGeneratedImage(file) || !remote && !localFile) throw new Error('只能保存 Codex 生成的图片。');
    const bytes = remote ? await remoteProjectImage(projectId, file) : null;
    const picked = await dialog.showSaveDialog(host.window, saveDialogOptions(file, app.getPath('pictures'), t('图片')));
    if (picked.canceled || !picked.filePath) return null;
    const target = saveTarget(picked.filePath, file);
    await (bytes ? fs.promises.writeFile(target, bytes) : fs.promises.copyFile(file, target));
    return target;
  });
}

// The roles at work under a pane, counted by its run board: what a project restart or an update restart would end.
function rolesAt({ sessions, AgentCalls }, pane) {
  const calls = sessions.get(pane)?.calls || AgentCalls.forTerminal(sessions, pane);
  return calls?.openDispatch().count ?? 0;
}

// Whether a pane's native conversation is answering.
function answering({ sessions, nativeSessions }, pane) {
  const s = sessions.get(pane);
  return !!s?.nativeStructured && s.cliActive && s.status !== 'exited' && ['running', 'waiting'].includes(nativeSessions?.snapshot(pane)?.state);
}

// What restarting the whole app would interrupt, by project: the roles at work and the assistants answering.
function runningWork(host) {
  return host.store.projects.map(project => {
    const panes = projectTerminalIds(project);
    const roles = panes.reduce((sum, pane) => sum + rolesAt(host, pane), 0);
    return { name: project.name, roles, answering: panes.filter(pane => answering(host, pane)).length };
  }).filter(item => item.roles || item.answering);
}

// A restart interrupts the roles at work under the panes it restarts: the owner confirms once, told how many. With none it
// just restarts; 重新连接 SSH, which ends an answer in flight with the connection, then asks what one pane's restart asks.
async function confirmProjectRestart(host, id, panes) {
  const { dialog, findProject, t, window } = host;
  const count = panes.reduce((sum, pane) => sum + rolesAt(host, pane), 0);
  if (!count) return findProject(id).kind !== 'ssh' || !panes.some(pane => answering(host, pane)) || host.confirmTerminalClose(id, '重启', true);
  const result = await dialog.showMessageBox(window, {
    type: 'question', title: t('重启当前项目'), message: t('重启“{name}”？', { name: findProject(id).name }),
    detail: t('有 {count} 个角色正在运行，重启会打断它们。', { count }), buttons: [t('取消'), t('确认重启')], defaultId: 0, cancelId: 0,
  });
  return result.response === 1;
}

function registerAppTerminal(host, { handle, listen }) {
  const { registerTerminalIpc, findProject, sessions, nativeSpecs, startTerminal, store, fs, handoffFile, confirmTerminalClose, restorePlans,
    disposeTerminal, startupErrors, broadcast, scheduleState, send } = host;
  // A start the window asks for is the owner asking: it ends a pane's wait for the owner, which a startup restore never does.
  const ownerStart = host.ownerStartsTerminal ? Object.assign(id => host.ownerStartsTerminal(id), startTerminal) : startTerminal;
  return registerTerminalIpc({ handle, listen, findProject, getSession: id => sessions.get(id),
    hasSession: id => sessions.has(id), nativeHost: id => nativeSpecs.has(id), startTerminal: ownerStart,
    addTerminal: (id, options) => store.addTerminal(id, options), removeTerminal: id => {
      store.removeTerminal(id); fs.promises.rm(handoffFile(id), { force: true }).catch(() => {});
      // A closed main terminal stays in the workspace under its id, so the page is told.
      host.typedDrafts?.keep(id, null); send('drafts:closed', id);
    },
    confirmTerminalClose, confirmProjectRestart: (id, panes) => confirmProjectRestart(host, id, panes), forgetRestorePlan: id => restorePlans.delete(id),
    disposeTerminal, restartPane: id => restartPane(host, id), clearStartupError: id => startupErrors.delete(id), broadcast, scheduleState, send,
    getActiveTerminal: () => host.activeTerminal, setActiveTerminal: value => { host.activeTerminal = value; }, setActiveFileTree: value => { host.activeFileTree = value; } });
}

module.exports = { registerApplicationIpc, registerNativeRequests, registerCallFile, registerTitlebarState, registerImageSave,
  registerAppTerminal, registerAppWorkspace, removeProject, runningWork, createTypedDrafts };
