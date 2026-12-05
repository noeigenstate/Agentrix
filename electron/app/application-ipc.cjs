const { canLead } = require('../features/cli-adapters/capabilities.mjs');
const { annotateConversationEntry } = require('../features/agents/owner-mention.mjs');
const { ownerDecisionsOf, notifyOwnerWaiting } = require('./owner-decisions.cjs');
const { restartPane } = require('./terminal-lifecycle.cjs');

function registerApplicationIpc(host) {
  const { createIpcAdapter, ipcMain, devUrl, t, report, nativeSessions, registerUnavailableNative, registerRoutingIpc, routing, dialog, store,
    workerTerminals, registerAgentsIpc, agents, shell, sessions, findProject, dashboard, readingHistory, listAgentCommands, interventions,
    registerSshIpc, getSSHInfo, sshAuth, startTerminal, startupErrors, broadcast, registerUpdatesIpc, updateManager, updateStoreSettings,
    allowEditorClose, liveTerminalCount, registerFilesIpc, remoteFor, fileOperations, clipboardWrites, clipboard, previewResources, affectsEditor,
    send, registerGitIpc, projectGit, setBranch, registerVoiceIpc, voiceManager, registerEditorIpc, registerNativeIpc, registerClipboardIpc, registerWindowIpc, requestQuit } = host;
  const decisions = ownerDecisionsOf(sessions);
  decisions?.bindHost(host);
  host.roomHost?.setOwnerDecisionObserver?.({
    observe: (project, terminalId, info) => decisions?.observe(project, terminalId, info),
    clear: terminalId => decisions?.clear(terminalId),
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
  if (nativeSessions) nativeSessions.register(handle);
  else registerUnavailableNative(handle);
  if (host.waitStuckRole) handle('agents:wait-stuck-role', host.waitStuckRole);
  registerTitlebarState(host, listen);
  registerRoutingIpc({ handle, routing, memberPresence: host.memberPresence, claudeFastRefusal: () => store.claudeFastMode?.reason });
  workerTerminals.register({ handle, listen, getWebContents: () => host.window?.webContents, report });
  registerAgentsIpc({ handle, agents, openExternal: url => shell.openExternal(url), getSession: id => sessions.get(id), findProject,
    routingOwned: projectId => routing.routingOwned(projectId),
    gradeDelivery: (grade, project, session) => {
      dashboard.grade(grade, project, session);
      host.recordGrade?.(grade, project, session);
    },
    readingPage: async (id, request) => {
      const page = await readingHistory.page(id, request.key, request.cursor), summary = readingHistory.summary(id);
      const mapEntry = summary?.key === page.key && summary.agent === 'claude' && host.roleNoticeSender
        ? entry => annotateConversationEntry(host.roleNoticeSender(summary.threadId, entry))
        : annotateConversationEntry;
      const entries = page.entries.map(mapEntry);
      if (summary?.key === page.key) host.rooms?.rememberReadingPage(id, summary, entries);
      return { ...page, entries };
    },
    // The legacy reply IPC remains inert; no planner relay requests are emitted.
    listAgentCommands, interventions, relayResult() {}, t });
  registerCallFile(host, handle);
  registerSshIpc({ handle, getSSHInfo, sshAuth, addSSH: input => store.addSSH(input), hasSession: id => sessions.has(id), getSession: id => sessions.get(id),
    startTerminal, setStartupError: (id, message) => startupErrors.set(id, message), broadcast });
  host.updatesIpc = registerUpdatesIpc({ handle, updateManager, updateSettings: patch => { updateStoreSettings(patch); broadcast(); },
    openExternal: url => shell.openExternal(url), getWindow: () => host.window, dialog, t,
    allowEditorClose, liveTerminalCount, runningWork: () => runningWork(host), setQuitting: value => { host.quitting = value; } });
  registerAppWorkspace(host, handle);
  host.filesIpc = registerFilesIpc({ handle, listen, findProject, remoteFor, fileOperations, clipboardWrites, clipboard, previewResources, affectsEditor, allowEditorClose, shell,
    getActiveFileTree: () => host.activeFileTree, setActiveFileTree: value => { host.activeFileTree = value; }, setActiveTerminal: value => { host.activeTerminal = value; }, send });
  registerGitIpc({ handle, findProject, projectGit,
    setBranch: (id, branch) => { setBranch(id, branch); if (branch) host.syncProjectCommits?.(store.findTerminal(id)?.project); },
    affectsEditor, allowEditorClose, getWindow: () => host.window, dialog, t });
  registerVoiceIpc({ handle, voiceManager });
  registerEditorIpc({ handle, listen });
  registerReadingIpc(host, handle);
  registerAgentLaunch(host, handle);
  registerNativeIpc({ handle });
  host.terminalInput = registerAppTerminal(host, { handle, listen });
  registerClipboardIpc({ handle, clipboardWrites, clipboard });
  registerWindowIpc({ handle, listen, getWindow: () => host.window, requestQuit });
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

function removeProject({ projectAccounts, codexAccounts, clearDispatchAccount, store, ciWatch, sessions, nativeSessions }, id) {
  ciWatch?.cancelProject(id);
  ownerDecisionsOf(sessions)?.clearProject(store.projects?.find(project => project.id === id), true);
  projectAccounts.close(id);
  codexAccounts.closeProject(id);
  clearDispatchAccount(id);
  nativeSessions?.forgetProject?.(id);
  store.remove(id);
}

function registerAppWorkspace(host, handle) {
  const { registerWorkspaceIpc, publicState, dialog, t, store, projectImageAuto, fs, getEditorFile, allowEditorClose,
    confirmTerminalClose, disposeProjectTerminals, findProject, previewResources,
    forgetBranch, broadcast, reorderTerminals, projectImageCandidates, updateStoreSettings, restorePlans, voiceManager } = host;
  registerWorkspaceIpc({ handle, publicState, dialog, getWindow: () => host.window, t, addProject: (folder, name) => {
    const added = store.add(folder, name); projectImageAuto.enqueue(added.project); return added;
  }, getRecentProjects: () => store.recentProjects(), getRecentSSH: () => store.recentSSH(),
    forgetRecentSSH: (host, folder) => store.forgetSSH(host, folder), clearSSHHistory: () => store.clearSSHHistory(), existsSync: fs.existsSync,
    getRecentEntry: folder => store.recentEntry(folder), forgetRecent: folder => store.forget(folder), clearHistory: () => store.clearHistory(),
    getEditorFile, allowEditorClose, confirmTerminalClose, disposeProjectTerminals, findProject, closeProjectPreviews: id => previewResources.closeProject(id),
    removeProject: id => removeProject(host, id),
    forgetBranch, broadcast, acknowledgeProject: id => store.acknowledge(id), reorderProjects: ids => store.reorderProjects(ids), reorderTerminals,
    setProjectImage: (id, image, mode) => {
      store.setProjectImage(id, image, mode);
      if (mode === 'auto' && !image) projectImageAuto.enqueue(store.projects.find(project => project.id === id));
    },
    listProjectImageCandidates: folder => projectImageCandidates(folder, 6, store.settings.theme),
    getSettings: () => store.settings, updateStoreSettings,
    clearRestorePlans: () => restorePlans.clear(), chooseVoiceModel: model => voiceManager.choose(model) });
}

function registerReadingIpc(host, handle) {
  const { fileCard, findProject, folderOf, remoteImage, remoteFor, registerImageIpc, app, sessions, clipboard,
    nativeImage, isGeneratedImage, documentText, previewResources, showWindow, send } = host;
  // A new project's card offers Claude Code and Codex, fresh or continuing this folder's latest conversation.
  handle('project:card', (id, file) => fileCard(findProject(id), file, folderOf(id)));
  const remoteProjectImage = (id, file) => remoteImage(remoteFor(id), file);
  registerImageIpc({ handle, app, findProject, getSession: id => sessions.get(id), clipboard, nativeImage, isGeneratedImage, remoteImage: remoteProjectImage });
  registerImageSave(host, handle, remoteProjectImage);
  // A Markdown file an agent wrote outside the project (its memory, a note in a temporary folder), whole, for its popup:
  // only Markdown, read where the project is (this computer, or the SSH computer through its worker).
  handle('agent:document', (id, file) => documentText(previewResources, findProject(id), file));
  // A decision waits on the reader (a permission, a question, a sign-in): with the window in the background, a short
  // notice names the project and what kind of thing it is, never the command or the answers; a click opens the
  // decisions. The window itself shows it on the home page and the count beside its tab.
  handle('decision:notify', (id, title, kind) => notifyOwnerWaiting(host, findProject(id), {
    title, kind, onClick: () => { showWindow(); send('decision:show'); },
  }));
}

function registerImageSave(host, handle, remoteProjectImage) {
  const { findProject, isGeneratedImage, fs, dialog, saveDialogOptions, app, t, saveTarget } = host;
  // The result card's 「保存图片」: a copy of the picture Codex generated, to where the reader picks. Null when the dialog is
  // dismissed. A picture an SSH project's agent drew is read back over its connection first, as for showing it.
  handle('agent:saveImageAs', async (file, projectId) => {
    const remote = typeof projectId === 'string' && findProject(projectId).kind === 'ssh';
    if (!isGeneratedImage(file) || !remote && !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('只能保存 Codex 生成的图片。');
    const bytes = remote ? await remoteProjectImage(projectId, file) : null;
    const picked = await dialog.showSaveDialog(host.window, saveDialogOptions(file, app.getPath('pictures'), t('图片')));
    if (picked.canceled || !picked.filePath) return null;
    const target = saveTarget(picked.filePath, file);
    await (bytes ? fs.promises.writeFile(target, bytes) : fs.promises.copyFile(file, target));
    return target;
  });
}

function registerAgentLaunch(host, handle) {
  const { findProject, folderOf, store, launchPlans, restorePlans, adapterOf, launchCommand, broadcast } = host;
  handle('agent:history', id => {
    if (findProject(id).kind !== 'ssh') return host.folderHistory(folderOf(id));
    // A launcher mount is not permission to connect or prompt for an SSH password.
    const saved = store.findTerminal(id).record.restore;
    return { claude: null, codex: saved?.threadId ? { id: saved.threadId } : null };
  });
  handle('agent:launch', async (id, agent, mode) => {
    const project = findProject(id), adapter = adapterOf(agent);
    if (!canLead(adapter?.manifest)) throw new Error('无效的助手。');
    if (!['new', 'continue'].includes(mode)) throw new Error('Unsupported agent session mode');
    if (adapter.terminal?.redirect === 'native') {
      const { nativeSessions } = host;
      if (!nativeSessions) throw new Error(adapter.nativePolicy.restoreWithoutNative);
      launchPlans.delete(id); restorePlans.delete(id);
      // start resolves the saved thread, or queries folder history, only after this click.
      await nativeSessions.start(id, { agent, resume: mode === 'continue' }); broadcast(); return true;
    }
    // Claude Code on another computer keeps its own conversations: it is asked to continue, never searched for here.
    const history = mode === 'continue' && project.kind !== 'ssh' ? (await host.folderHistory(folderOf(id)))[agent] : null;
    const command = project.kind === 'ssh' && mode === 'continue' && adapter.terminal?.resumeLine ? adapter.terminal.resumeLine() : launchCommand(agent, history);
    const existing = host.sessions?.get(id);
    if (existing && existing.status !== 'exited') return false;
    launchPlans.set(id, { agent, command, threadId: history?.id || null });
    try { host.startTerminal(id, true); }
    catch (error) { launchPlans.delete(id); throw error; }
    broadcast(); return true;
  });
}

function observeOwnerTerminalWrites(listen, sessions, now = Date.now, rememberTerminalInput) {
  return (channel, callback) => listen(channel, channel !== 'terminal:write' ? callback : (id, data, answer) => {
    const s = sessions.get(id), previous = s?.submissions?.sent, mixed = s?.memoryMixedInput;
    const result = callback(id, data, answer);
    const sent = s?.submissions?.sent;
    if (s && !s.submissions?.hasText) s.memoryMixedInput = false;
    if (!s?.cliActive || s.nativeStructured || answer === true || !sent?.length || previous === sent || mixed) return result;
    ownerDecisionsOf(sessions)?.clear(id);
    const at = now();
    s.memoryOwnerSubmissions = (s.memoryOwnerSubmissions ?? []).filter(item => item.at >= at - 30000);
    for (const text of sent) if (text && text.length < 4000) {
      const submission = { text, at };
      s.memoryOwnerSubmissions.push(submission);
      rememberTerminalInput?.(s, submission);
    }
    s.memoryOwnerSubmissions = s.memoryOwnerSubmissions.slice(-64);
    return result;
  });
}

// The roles at work under a pane, counted by its run board: what a project restart or an update restart would end.
function rolesAt({ sessions, AgentCalls }, pane) {
  const s = sessions.get(pane), calls = s?.calls || s?.switchPreviousHost?.calls || AgentCalls.forTerminal(sessions, pane);
  return calls?.openDispatch().count ?? 0;
}

// Whether a pane's assistant is answering: a native conversation's own state, otherwise the activity its card shows as working.
function answering({ sessions, nativeSessions }, pane) {
  const current = sessions.get(pane), s = current?.switchPreviousHost || current;
  if (!s?.cliActive || s.status === 'exited') return false;
  if (s.nativeStructured) return ['running', 'waiting'].includes(nativeSessions?.snapshot(pane)?.state);
  return !!s.completionWork?.reading || s.codexActivity === 'working';
}

// What restarting the whole app would interrupt, by project: the roles at work and the assistants answering.
function runningWork(host) {
  return host.store.projects.map(project => {
    const panes = [project.id, ...(project.terminals || []).map(item => item.id)];
    const roles = panes.reduce((sum, pane) => sum + rolesAt(host, pane), 0);
    return { name: project.name, roles, answering: panes.filter(pane => answering(host, pane)).length };
  }).filter(item => item.roles || item.answering);
}

// A restart interrupts the roles at work under the panes it restarts: the owner confirms once, told how many. With none it
// just restarts.
async function confirmProjectRestart(host, id, panes) {
  const { dialog, findProject, t, window } = host;
  const count = panes.reduce((sum, pane) => sum + rolesAt(host, pane), 0);
  if (!count) return true;
  const result = await dialog.showMessageBox(window, {
    type: 'question', title: t('重启当前项目'), message: t('重启“{name}”？', { name: findProject(id).name }),
    detail: t('有 {count} 个角色正在运行，重启会打断它们。', { count }), buttons: [t('取消'), t('确认重启')], defaultId: 0, cancelId: 0,
  });
  return result.response === 1;
}

function registerAppTerminal(host, { handle, listen }) {
  const { registerTerminalIpc, findProject, sessions, nativeSpecs, startTerminal, claudeConfigDir, writeFileAtomic,
    store, fs, handoffFile, confirmTerminalClose, restorePlans, disposeTerminal, startupErrors, broadcast, scheduleState, applyActivity, pollAfterSubmission, send } = host;
  const terminal = registerTerminalIpc({ handle, listen: observeOwnerTerminalWrites(listen, sessions, host.now, host.rememberTerminalInput), findProject,
    getSession: id => { const host = sessions.get(id); return host?.switchPreviousHost || host; },
    hasSession: id => sessions.has(id), nativeHost: id => nativeSpecs.has(id), startTerminal,
    fastSettings: { claudeConfigDir, writeFileAtomic, onQuit: fn => host.app?.once('will-quit', fn),
      report: error => { console.error('Fast settings:', error.message); host.report?.(error); } },
    addTerminal: (id, options) => store.addTerminal(id, options), removeTerminal: id => { store.removeTerminal(id); fs.promises.rm(handoffFile(id), { force: true }).catch(() => {}); },
    confirmTerminalClose, confirmProjectRestart: (id, panes) => confirmProjectRestart(host, id, panes), forgetRestorePlan: id => restorePlans.delete(id),
    disposeTerminal, restartPane: id => restartPane(host, id), clearStartupError: id => startupErrors.delete(id), broadcast, getProjectById: id => store.projects.find(p => p.id === id),
    acknowledgeProject: id => store.acknowledge(id), expectCompletion: id => store.expectCompletion(id), scheduleState, applyActivity, pollAfterSubmission, send,
    getActiveTerminal: () => host.activeTerminal, setActiveTerminal: value => { host.activeTerminal = value; }, setActiveFileTree: value => { host.activeFileTree = value; } });
  return { ...terminal, write(id, data, answer) {
    const s = sessions.get(id);
    const result = terminal.write(id, data, answer);
    if (s) {
      s.memoryMixedInput = s.submissions?.hasText === true;
      s.memoryOwnerSubmissions = [];
    }
    return result;
  } };
}

module.exports = { registerApplicationIpc, registerCallFile, registerTitlebarState, registerImageSave, registerAgentLaunch,
  registerAppTerminal, registerAppWorkspace, removeProject, observeOwnerTerminalWrites, runningWork };
