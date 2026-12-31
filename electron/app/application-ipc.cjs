const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { createOwnerAnswers } = require('./owner-question-list.cjs');
const { createTypedDrafts, createHeldMessages, savedDrafts } = require('./typed-drafts.cjs');
const { createCarryOn } = require('./carry-on.cjs');
const { createGoneFiles } = require('./attached-files.cjs');
const { createLeadPositions } = require('./lead-positions.cjs');
const { projectTerminalIds } = require('./public-state.cjs');
const { restartPane } = require('./terminal-lifecycle.cjs');
const { paneWorking, paneWaiting } = require('../features/terminal-events/turn-activity.cjs');
const { positionOf } = require('../shared/positions.mjs');

// How long the window may take to cover itself before an update.
const COVER_MS = 3000;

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
    hear: (terminalId, message) => decisions?.questions.hear(terminalId, message),
    // An answer from the list settles its own question, once a member has it.
    clear: (terminalId, { withLead = true } = {}, messageId) => decisions?.questions.answerOf(messageId) || decisions?.clear(terminalId, { rolesOnly: !withLead }),
  });
  const adapter = createIpcAdapter({ ipcMain, getWindow: () => host.window, devUrl, t, report }), { listen } = adapter;
  const { handle, waiting } = countRequests(adapter.handle);
  host.registerMemoryIpc?.({ handle, findProject, openProjectMemory: host.openProjectMemory, broadcast });
  if (host.rooms) handle('room:history', host.rooms.history);
  if (host.roomHost) {
    handle('room:members', host.roomHost.members);
    handle('room:send', host.roomHost.send);
    handle('room:withdraw', host.roomHost.withdraw);
    handle('room:stop-and-resume', host.roomHost.stopAndResume);
    handle('room:entries', host.roomHost.entries);
  }
  if (decisions) {
    const answers = createOwnerAnswers(host, decisions);
    handle('owner-questions:answer', answers.answer);
    handle('owner-questions:settle', answers.settle);
  }
  registerNativeRequests(host, handle);
  if (host.leadPositions) for (const action of ['split', 'join']) handle(`positions:${action}`, projectId => host.leadPositions[action](projectId));
  if (host.stopManager) handle('project:stop-manager', projectId => host.stopManager(projectId));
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
    allowEditorClose, liveTerminalCount, endingNotes, runningWork: () => runningWork(host), setQuitting: value => { host.quitting = value; },
    holdTurns: host.holdTurns, waitingCount: () => host.nativeSessions?.waitingCount() ?? 0, coverMs: COVER_MS, unsettled: () => host.dialog.anyOpen() || !!host.getEditorFile() });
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
    host.heldMessages?.readAttaching?.(host.typedDrafts.attaching);
    host.heldMessages?.readGiven?.(host.typedDrafts);
    handle('drafts:typed', terminalId => host.typedDrafts.all(terminalId, t));
    const { keep, next } = watchKeeps(host.typedDrafts.keep);
    listen('drafts:keep', keep);
    host.nextKeep = next;
  }
  registerAppTerminal(host, { handle, listen });
  registerClipboardIpc({ handle, clipboardWrites, clipboard });
  registerWindowIpc({ handle, listen, getWindow: () => host.window, requestQuit });
  return { blocker: () => restartBlocker(host) ?? waiting(), laterBlocker: () => laterRestartBlocker(host) };
}

// What the window asked for and still waits for: a message on its way, a file being copied, a question of the system. One asked just now is 'passing':
// the window asks for something all the time, so only one that lasts holds a restart up, but none is cut off.
const LASTING_MS = 2000;
function countRequests(handle, now = () => performance.now()) {
  const asked = new Set();
  return {
    handle: (channel, fn) => handle(channel, (...args) => {
      const answer = fn(...args);
      if (typeof answer?.then !== 'function') return answer;
      const request = { at: now() }, done = () => { asked.delete(request); };
      asked.add(request); answer.then(done, done);
      return answer;
    }),
    // The first is the oldest.
    waiting() { const [oldest] = asked; return !oldest ? null : now() - oldest.at >= LASTING_MS ? 'request' : 'passing'; },
  };
}

// next: true once the page says unsent words again, false when it does not. It says them as typing pauses, and at least every 2 seconds while it goes on (draft-keep.ts).
const NEXT_KEEP_MS = 2500;
function watchKeeps(keep, wait = NEXT_KEEP_MS) {
  let told = Promise.withResolvers();
  return {
    keep(...args) { try { keep(...args); } finally { told.resolve(true); told = Promise.withResolvers(); } },
    async next() {
      let timer;
      try { return await Promise.race([told.promise, new Promise(resolve => { timer = setTimeout(resolve, wait, false); })]); } finally { clearTimeout(timer); }
    },
  };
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

function removeProject({ projectAccounts, codexAccounts, clearDispatchAccount, store, ciWatch, sessions, nativeSessions, releaseProjectMemory, letters, teamFolders }, id) {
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
  letters?.remove(id);
  if (leaving) void teamFolders?.remove(leaving);
}

// What the owner wrote in these panes that nobody has yet, as the question before they close or their project is removed names it: the words in each message box,
// the messages that came back, those no CLI has taken yet (the router holds each whole until then) and those waiting for a member. A line half typed in the owner's
// own shell is not among them: nothing tells it from what the shell wrote.
const MOST_NAMED = 3, NAMED_LENGTH = 40;
async function unsentIn(host, panes) {
  const onPage = await draftsOnPage(host, panes), { typedDrafts, heldMessages, nativeSessions, roomHost, t } = host;
  const kept = new Map(typedDrafts?.all().kept), justTyped = new Set(nativeSessions?.draftPanes?.()), found = [];
  let toMembers = false;
  const holds = ({ text, pictures, quote, clip, files, reading, notRead }) => !!(text?.trim() || pictures?.length || quote || clip || files?.length || reading || notRead);
  for (const id of panes) {
    const { returned = [], ...box } = kept.get(id) ?? {}, { drafts: [shown = {}, ...unsent] = [], sameAs } = onPage.get(id) ?? {}, byId = new Map(), mail = [];
    const waits = roomHost?.hasWaitingMail?.(id, message => mail.push(message));
    // Main keeps the box without its number: it is the page's where both say the same.
    const boxes = holds(shown) && shown.text === box.text ? [shown] : [box, shown];
    for (const item of [...boxes, ...returned, ...unsent, ...heldMessages?.unsent(id) ?? [], ...mail]) {
      const key = sameAs?.get(item.id) ?? item.id ?? item;
      if (holds(item) && !byId.has(key)) byId.set(key, item);
    }
    found.push(...byId.values());
    toMembers ||= waits && !mail.length;
    // The page says the words a moment after they are typed, and at once that there are some.
    if (justTyped.has(id) && !kept.has(id) && ![shown, ...unsent].some(holds)) found.push({});
  }
  const nameOf = ({ text = '', pictures, quote, clip, files }) => {
    const words = [...text.replace(/\s+/g, ' ').trim()];
    if (!words.length) return pictures?.length ? t('图片') : clip ? t('一段视频') : files?.length ? t('附加的文件') : quote ? t('引用') : t('未发送的消息');
    return `“${words.slice(0, NAMED_LENGTH).join('')}${words.length > NAMED_LENGTH ? '…' : ''}”`;
  };
  return [...found.slice(0, MOST_NAMED).map(nameOf), ...(found.length > MOST_NAMED ? [t('还有 {count} 条', { count: found.length - MOST_NAMED })] : []),
    ...(toMembers ? [t('还没送到成员的消息')] : [])];
}

// The box and the unsent messages of each pane as the page's own copy has them (draft-keep.ts), which has also what main is not given: a refused `!` line and a
// text too long for its record. sameAs: the id of the send each of its drafts came back from, and by which main has the send's message to the lead, by the ids
// of those drafts and of its message to the members: what stands in several places is one. Where the page does not answer in time, main goes by what it knows.
const PAGE_COPY_MS = 1000;
async function draftsOnPage({ window, report }, panes) {
  try {
    const copies = await askPage(window, `${JSON.stringify(panes)}.map(id => sessionStorage.getItem('agentrix:drafts:' + id))`, PAGE_COPY_MS);
    return new Map(panes.map((id, index) => {
      const { box, unsent = [], sends = [] } = JSON.parse(copies[index] ?? '{}'), drafts = [box ?? {}, ...unsent];
      const sameAs = new Map([...sends.map(({ roomId, messageId }) => [roomId, messageId]), ...drafts.flatMap(({ id, from }) => from ? [[id, sends[from.send].messageId]] : [])]);
      return [id, { sameAs, drafts: drafts.map(({ images, ...draft }) => ({ ...draft, pictures: images })) }];
    }));
  } catch (error) { report?.(error); return new Map(); }
}

function registerAppWorkspace(host, handle) {
  const { registerWorkspaceIpc, publicState, dialog, t, store, projectImageAuto, fs, getEditorFile, allowEditorClose,
    confirmTerminalClose, disposeProjectTerminals, findProject, previewResources,
    forgetBranch, broadcast, reorderTerminals, projectImageCandidates, updateStoreSettings, restorePlans, voiceManager, takeLaunchProject, projectData } = host;
  registerWorkspaceIpc({ handle, publicState, dialog, getWindow: () => host.window, t, takeLaunchProject, projectLocator: () => store.locator(), addProject: (folder, name) => {
    const added = store.add(folder, name); if (added.project) projectImageAuto.enqueue(added.project); return added;
  }, getRecentProjects: () => store.recentProjects(), getRecentSSH: () => store.recentSSH(),
    forgetRecentSSH: (host, folder) => store.forgetSSH(host, folder), clearSSHHistory: () => store.clearSSHHistory(), existsSync: fs.existsSync,
    getRecentEntry: folder => store.recentEntry(folder), forgetRecent: folder => store.forget(folder), clearHistory: () => store.clearHistory(),
    getEditorFile, allowEditorClose, findProject,
    // What still runs is known only while the panes are there.
    disposeProjectTerminals: project => { host.teamFolders?.leave(project); disposeProjectTerminals(project); },
    confirmTerminalClose: (id, verb, all, deletes) => confirmTerminalClose(id, verb, all, deletes, () => unsentIn(host, projectTerminalIds(findProject(id)))),
    closeProjectPreviews: id => previewResources.closeProject(id),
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
  handle('agent:goneFiles', createGoneFiles(host));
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

// Whether an owner's shell runs something, or holds a line begun. One whose prompt was never seen counts.
const shellBusy = s => s.status !== 'exited' && !(s.ready && !s.inputDirty && !s.pastes?.size && !s.gate?.pendingTyping);

// Whether a pane's conversation is at work or waits for the owner, or would not open again with the app. One nobody wrote in has nothing to open again.
function conversationHolds({ store, nativeSessions }, s) {
  const unused = !!nativeSessions?.isUnused(s.terminalId);
  if (!store.settings.restoreSessions && !unused) return true;
  if (s.status === 'exited') return false;
  const restore = store.findTerminal(s.terminalId)?.record.restore;
  return s.cliActive && paneWorking(s, s.calls?.openDispatch?.(), Date.now()) || paneWaiting(s) || !unused && restore !== null && !restore?.terminal;
}

// While an update is about to close the app no turn begins: conversations keep what they are sent, and members count as away, so mail for them waits in its
// outbox on the disk. hold() answers what ends it.
function createTurnHold(host) {
  let held = false;
  const away = roles => roles?.map(role => ({ ...role, presence: { state: 'offline' } }));
  return {
    seen: info => held && info ? { ...info, roles: away(info.roles), currentRoles: away(info.currentRoles) } : info,
    // asked: the owner asked for the update (router.cjs pauseTurns).
    hold(options) {
      const resume = host.nativeSessions?.pauseTurns(options);
      held = true;
      return () => {
        held = false;
        resume?.();
        for (const project of host.store.projects) for (const id of projectTerminalIds(project)) void host.roomHost.refreshRoom(project.id, id).catch(host.report);
      };
    },
  };
}

// What a restart nobody was asked about would cut off or lose, as far as main knows at once; null for nothing.
function restartBlocker(host) {
  const { store, sessions, nativeSessions, roomHost, ciWatch } = host, decisions = ownerDecisionsOf(sessions);
  // A workspace that cannot be saved would not come back as it is.
  if (host.quitting || store.readOnly) return 'workspace';
  if (host.dialog.anyOpen()) return 'dialog';
  if (host.getEditorFile()) return 'editor';
  if (ciWatch.list().length) return 'ci';
  if (store.projects.some(project => decisions.hasForProject(project))) return 'question';
  for (const s of sessions.values()) if (s.nativeStructured && s.status !== 'exited' && paneWaiting(s)) return 'question';
  if (store.projects.flatMap(projectTerminalIds).some(id => nativeSessions?.atWork(id) || rolesAt(host, id) || roomHost.hasWaitingMail(id))) return 'work';
  for (const s of sessions.values()) if (s.nativeStructured ? conversationHolds(host, s) : shellBusy(s)) return s.nativeStructured ? 'conversation' : 'terminal';
  return null;
}

// The file editor's text is known by its unsaved mark, and a terminal's hidden field holds none of the owner's words. The Settings window (.settings-paned) is no
// open dialog. fields: the text fields that are no message box, of the settings and of a memory form; a key typed in one never leaves the page.
const PAGE_LOOK = `(() => ({
  open: !!document.querySelector('dialog[open]:not(.settings-paned), .tour-layer')
    || [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some(node => node.getClientRects().length > 0),
  dictating: !!document.querySelector('.voice-overlay'),
  words: [...document.querySelectorAll('textarea:not(.xterm-helper-textarea, .file-text-editor, .settings-paned *)')].map(box => box.value).filter(Boolean),
  fields: [...document.querySelectorAll('.settings-paned :is(textarea, input:not([type]), input[type="text"], input[type="password"]), .tm-form input')]
    .map(box => box.type === 'password' && box.value ? '\\0' : box.value).filter(Boolean),
}))()`;
const PAGE_LOOK_MS = 5000;

async function askPage(window, script, ms = PAGE_LOOK_MS) {
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(reject, ms, new Error('The page did not answer.')); });
  try { return await Promise.race([window.webContents.executeJavaScript(script), late]); } finally { clearTimeout(timer); }
}

// What of the unsent messages the next start of the app would lack. 'draft': words main was given or the page shows that are not in the file, or something
// attached that is still being read and would be cut off. 'picture': one the page has and the disk could not take. A picture that is gone everywhere holds nothing.
function unsentLost({ typedDrafts, draftsFile, nativeSessions, report }, words) {
  const { kept } = typedDrafts.all(), saved = savedDrafts(draftsFile, report);
  const draftsIn = ({ returned = [], ...box }) => [box, ...returned], drafts = [...saved.values()].flatMap(draftsIn), texts = new Set(drafts.map(({ text }) => text));
  const safe = kept.every(([id, { text, returned }]) => saved.get(id)?.text === text && saved.get(id).returned?.length === returned?.length)
    && ![...drafts, ...kept.flatMap(([, typed]) => draftsIn(typed))].some(({ reading }) => reading)
    && (nativeSessions?.draftPanes() ?? []).every(id => saved.has(id)) && words.every(text => texts.has(text));
  return !safe ? 'draft' : typedDrafts.unheld() ? 'picture' : null;
}

// Whether a text field of the settings holds something else than what is saved: it is saved only as the field is left.
function unsavedField({ settings }, fields) {
  const saved = new Set(Object.values(settings).filter(value => typeof value === 'string').map(value => value.trim()));
  return fields.some(text => text.trim() && !saved.has(text.trim()));
}

// The same for what takes a moment to find out: the programs and roles that would end, and what the page has open. Words typed just now are on the disk a moment
// later, so the page is looked at again once it has said them.
const DRAFT_LOOKS = 4;
// The page's own copy has also the drafts main is not given.
async function attachingOnPage(host) {
  const copies = await draftsOnPage(host, host.store.projects.flatMap(projectTerminalIds));
  return [...copies.values()].some(({ drafts }) => drafts.some(({ reading }) => reading));
}
async function laterRestartBlocker(host) {
  if ((await host.endingNotes()).length) return 'programs';
  if (await host.openRoles(host.store.projects.flatMap(projectTerminalIds))) return 'roles';
  for (let look = 1, more = !!host.nextKeep; ; look++) {
    const { open, dictating, words, fields = [] } = await askPage(host.window, PAGE_LOOK);
    if (open) return 'dialog';
    if (dictating) return 'dictation';
    if (unsavedField(host.store, fields)) return 'field';
    const lost = unsentLost(host, words) ?? (await attachingOnPage(host) ? 'draft' : null);
    if (!lost || !more || look === DRAFT_LOOKS) return lost;
    more = await host.nextKeep();
  }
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
    // A restart keeps the words of its pane.
    confirmTerminalClose: (id, verb) => {
      if (verb === '关闭' && positionOf(store.findTerminal(id)?.project, id)) throw new Error('一个岗位的对话不能单独关闭。先合回一个总指挥。');
      return confirmTerminalClose(id, verb, false, undefined, verb === '关闭' ? () => unsentIn(host, [id]) : undefined);
    },
    confirmProjectRestart: (id, panes) => confirmProjectRestart(host, id, panes), forgetRestorePlan: id => restorePlans.delete(id),
    disposeTerminal, restartPane: id => restartPane(host, id), clearStartupError: id => startupErrors.delete(id), broadcast, scheduleState, send,
    getActiveTerminal: () => host.activeTerminal, setActiveTerminal: value => { host.activeTerminal = value; }, setActiveFileTree: value => { host.activeFileTree = value; } });
}

module.exports = { registerApplicationIpc, registerNativeRequests, registerCallFile, registerTitlebarState, registerImageSave,
  registerAppTerminal, registerAppWorkspace, removeProject, runningWork, restartBlocker, laterRestartBlocker, createTurnHold, createTypedDrafts, createHeldMessages, countRequests, watchKeeps,
  createCarryOn, createLeadPositions };
