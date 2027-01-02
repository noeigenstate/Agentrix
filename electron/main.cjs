const { app, BrowserWindow, ipcMain, dialog: systemDialog, desktopCapturer, Tray, Menu, nativeImage, clipboard, shell, screen, protocol, session: electronSession, net: electronNet, nativeTheme } = require('electron');
const { configureApplication, prepareWindowIcon, prepareShellIntegration } = require('./app/platform-startup.cjs');
const { installed, appUserModelId, relaunchDisplayName, voiceDirectory, initializeDevProfile } = configureApplication(app);
if (!app.requestSingleInstanceLock()) {
  console.log(`Kapelo is already running with the profile ${app.getPath('userData')}; its window was brought to the front.`);
  return app.quit();
}

const path = require('node:path');
const { createProcessJob, registerQuit, cleanStaleRuntimeFolders, startNativeWithWarnings } = require('./app/process-lifecycle.cjs');
const root = path.join(__dirname, '..');
const integrationDir = app.isPackaged ? path.join(process.resourcesPath, 'integration') : path.join(root, 'integration');
// Before anything here starts a process: one started earlier could outlive the app.
const processJob = createProcessJob({ integrationDir, shell });
const processesEndWithApp = processJob.attach();
const { endOwnedProcesses, endLeaving } = require('./features/agents/own-processes.cjs');
endOwnedProcesses({ helper: processJob.helper });

const { createCodexServices, createClaudeAccountService, createCliChecks, createModelProbes } = require('./features/agents/usage-host.cjs');
const { registerApplicationIpc, runningWork, createTurnHold, createTypedDrafts, createHeldMessages, createCarryOn, createLeadPositions } = require('./app/application-ipc.cjs');
const { createRoomHistory, isWorkspaceLoaded } = require('./app/room-history.cjs');
const { createRoomHost } = require('./app/room-host.cjs');
const { ownerDecisionsOf } = require('./app/owner-decisions.cjs');
const { createLetters } = require('./features/native-session/letters.cjs');
const { readLeadRoles } = require('./features/agents/lead-runs.cjs');
const { stderrTail } = require('./features/agents/start-failure.cjs');
const { createManagerWork, createPublicState, createStateBroadcaster, projectTerminalIds } = require('./app/public-state.cjs');
const { createSessionPresentation } = require('./app/session-presentation.cjs');
const { createWindowHost, createTranslator } = require('./app/window-host.cjs');
const { openMainWindow, loadMainWindow, startFailed, registerLaunchRequests } = require('./app/window-startup.cjs');
const { createProjectPreviews, autoProjectImages } = require('./app/project-previews.cjs');
const { registerWindowIpc } = require('./app/window-ipc.cjs');
const { registerAppSchemes, registerAppProtocols } = require('./app/protocols.cjs');
const { registerWindowContents, registerWindowLifecycle, windowPlace, setShortcutRecording } = require('./app/window-events.cjs');
const { registerWindowZoom } = require('./app/window-zoom.cjs');
const { createImageTools, registerImageIpc } = require('./app/images.cjs');
const { createAttachedFiles } = require('./app/attached-files.cjs');
const { createProjectHandoff } = require('./app/project-handoff.cjs');
const { createMemberAvailability, withMemberPresence } = require('./features/native-session/member-availability.cjs');
const { createMainMemory, registerMemoryIpc } = require('./features/memory/ipc.cjs');
const { createAbnormalExit, REOPENED_FLAG, createCloseGuards, createTerminalLifecycle, createStartupRestores, restoreTerminals } = require('./app/terminal-lifecycle.cjs');
const { registerClipboardIpc } = require('./shared/clipboard-ipc.cjs');
const { registerTerminalIpc, detachTerminalViews } = require('./features/terminal/ipc.cjs');
const { registerNativeIpc } = require('./features/terminal/native-ipc.cjs');
const { createSwitchHost } = require('./features/terminal/switch-host.cjs');
const { createShellEvents } = require('./features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('./features/terminal-events/turn-activity.cjs');
const { createRoleNotices } = require('./features/terminal-events/role-notices.cjs');
const { createTeamFolders, writeBootstrap, removeBootstrap, updateBootstrapBackground, updateBootstrapLead, updateBootstrapMode, updateDispatchSeats, updateDispatchLaunchSeats } = require('./features/terminal-events/bootstrap-file.cjs');
const { refreshRemoteRouting } = require('./features/ssh/routing.cjs');
const { claudeBackgroundEnvironment } = require('./shared/claude-background.cjs');
const { createNativeHost } = require('./features/native-session/host.cjs');
const { createProcessBudget } = require('./features/resources/process-budget.cjs');
const { registerRoleStarts } = require('./features/resources/role-starts.cjs');
const { createCiWatch } = require('./features/ci-watch/index.cjs');
const { createSchedules } = require('./features/schedules/index.cjs');
const { createRoleWaits } = require('./features/role-waits/index.cjs');
const { createNativeSessions, createNativeUsage } = require('./features/native-session/index.cjs');
const { id: validNativeId } = require('./features/native-session/validate.cjs');
const { createHostInputs } = require('./features/native-session/host-inputs.cjs');
const { createProjectAccounts } = require('./features/native-session/project-accounts.cjs');
const { inspectClaudeExecutable, resolveClaudeExecutable } = require('./features/claude-sdk/executable.cjs');
const { createLocator } = require('./features/claude-runtime/locator.cjs');
const { createStoredPathReader } = require('./features/claude-runtime/path-env.cjs');
const { recoveryWarnings, readJson: readNativeJson, writeJson: writeNativeJson } = require('./features/native-session/storage.cjs');
const claudeSdk = () => require('./features/claude-sdk/index.cjs');
const netRequest = net => claudeSdk().netRequest(net);
const { adapters, adapterOf, adapterOfModel, bindNativeAdapters, legacyRestoreAgent, support } = require('./features/cli-adapters/registry.cjs');
const { createSdkLoader } = require('./features/claude-sdk/runtime.cjs');
const { registerClaudeWorker, registerAgyWorker } = require('./features/native-session/worker.cjs');
const { agyProfileDir } = require('./features/agy-acp/profile.cjs');
const { createProjectData } = require('./features/agy-acp/project-data.cjs');
const { registerWorkspaceIpc } = require('./features/workspace/ipc.cjs');
const { listProjectImageCandidates, LIMITS: PROJECT_IMAGE_LIMITS } = require('./features/workspace/project-images.cjs');
const { createProjectImageAuto } = require('./features/workspace/project-image-auto.cjs');
const { createSshRuntime } = require('./features/ssh/runtime.cjs');
const { registerSshIpc } = require('./features/ssh/ipc.cjs');
const { createSshView } = require('./features/ssh/view.cjs');
const { registerFilesIpc } = require('./features/files/ipc.cjs');
const { createEditorGuard } = require('./features/files/editor-guard.cjs');
const { createGitRuntime } = require('./features/git/runtime.cjs');
const { registerGitIpc } = require('./features/git/ipc.cjs');
const { registerUpdatesIpc } = require('./features/updates/ipc.cjs');
const { createAutoInstall, registerAutoInstallIpc, countDialogs } = require('./features/updates/auto-install.cjs');
const dialog = countDialogs(systemDialog);
const { createCliUpdates, registerCliUpdatesIpc } = require('./features/updates/cli-updates.cjs');
const { registerAgentsIpc } = require('./features/agents/ipc.cjs');
const { createInterventions } = require('./features/agents/interventions.cjs');
const { registerRoutingIpc } = require('./features/routing/ipc.cjs');
const { RoutingStore, probeCodex, probeClaude } = require('./features/routing/store.cjs');
const { createTeamEdits } = require('./features/routing/team-edit.cjs');
const { writeFileAtomic } = require('./atomic-write.cjs');
const { retryFileOperation } = require('./file-retry.cjs');
const { folderHistory } = require('./features/agents/launch.cjs');
const { READING_NOTE } = require('./features/agents/reading-note.cjs');
const { startupNote, withoutEmptyHandoff } = require('./features/agents/handoff.cjs');
const { writeSeatMap } = require('./features/agents/call-seat.cjs');
const { createDispatchIntake, reportDispatchRefusal, readRoleReceipt: readDispatchReceipt } = require('./features/agents/dispatch-intake.cjs');
const { readClaudeAccountCache, configureAccountKey } = require('./features/agents/agent-usage.cjs');
const { AgentCalls } = require('./features/agents/agent-calls.cjs');
const { sameDirectory, disposeAll: disposeSessionFiles } = require('./session-files.cjs');
const { DashboardRecords, quotaScope } = require('./features/dashboard/records.cjs');
const { createDashboard } = require('./features/dashboard/index.cjs');
const { routingNote } = require('./features/dashboard/decisions.cjs');
const { CodexAccountUsage } = require('./features/agents/codex-account-usage.cjs');
const { createRpc: createResetRpc } = require('./features/codex-app-server/codex-rpc.cjs');
const { createCodexLocator } = require('./features/codex-runtime/locator.cjs');
const { scanDrives, fixedDrives } = require('./features/codex-runtime/drive-scan.cjs');
const { setThumbnailer, isGeneratedImage, setGeneratedPreview, setConversationTranslator } = require('./conversation.cjs');
const { saveDialogOptions, saveTarget } = require('./image-save.cjs');
const { registerVoiceIpc } = require('./features/voice/ipc.cjs');
const { createIpcAdapter } = require('./shared/ipc.cjs');
const { positionOf, positionPanes } = require('./shared/positions.mjs');
const fs = require('node:fs');
const os = require('node:os');
const { execFile, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const pty = require('node-pty');
const { WorkspaceStore } = require('./state.cjs');
const { createEventServer } = require('./events.cjs');
const { ProjectGit } = require('./project-git.cjs');
const { acceptShellEvent, PromptMarkers, InputGate } = require('./terminal-input.cjs');
const { PromptQueue, promptSummary: summarizeTask, rememberClaudeSource } = require('./prompt-queue.cjs');
const { CompletionWork } = require('./completion-work.cjs');
const { createTerminalEnvironment } = require('./terminal-env.cjs');
const { adoptSystemProxy, sessionProxy } = require('./system-proxy.cjs');
const { PreviewResources } = require('./preview-resources.cjs');
const { createFileCards, documentText } = require('./features/files/file-cards.cjs');
const { createGeneratedImages, remoteImage } = require('./features/generated-images/generated-images.cjs');
const { UpdateManager, isInstalledBuild, distributionOf } = require('./updates.cjs');
const { getSSHInfo } = require('./ssh-config.cjs');
const { SSHAuthServer } = require('./ssh-auth.cjs');
const remoteConnection = require('./remote-connection.cjs');
const { RemoteConnection } = remoteConnection;
const { FileOperations } = require('./file-operations.cjs');
const { ClipboardWrites } = require('./clipboard-writes.cjs');
const { VoiceManager } = require('./voice.cjs');
const { ActionLog } = require('./agent-actions.cjs');
const { ConversationLog } = require('./conversation.cjs');
const { listAgentCommands } = require('./agent-commands.cjs');
const { claudeConfigDir, useWorkerSessions } = require('./claude-sessions.cjs');
const { createRunFacts } = require('./app/run-facts.cjs');
const { AgentsManager, claudeState, codexState, onPath } = require('./agents.cjs');
const { macShell, linuxShell, shellEnvironment, zshEnvironment, bashArguments, withoutAppImage, terminalLocale } = require('./zsh-terminal.cjs');

const { ClaudeAccountUsage, createClaudeReadSchedule } = require('./features/agents/claude-account-usage.cjs');
const claudeSchedule = createClaudeReadSchedule();
const storedPath = createStoredPathReader();
const { codexLocator, codexExecutable, codexAccounts, projectAccounts } = createCodexServices({
  createCodexLocator: options => createCodexLocator({ storedPath, ...options }), scanDrives, fixedDrives, os, path, app, readNativeJson, writeNativeJson, CodexAccountUsage, adapterOf,
  createResetRpc, createProjectAccounts, readClaudeAccountCache, configureAccountKey, claudeSchedule, fetch: (url, options) => electronNet.fetch(url, options),
  get agents() { return agents; },
  get routing() { return routing; },
});
const claudeAccounts = createClaudeAccountService({ ClaudeAccountUsage, adapterOf, electronNet, claudeSchedule });
const devUrl = !app.isPackaged ? process.env.AGENTRIX_DEV_URL : null;
initializeDevProfile();
const dashboard = new DashboardRecords(app.getPath('userData'));
registerAppSchemes(protocol);

// Text shown by the main process follows the language chosen in settings (Chinese source -> locales/en.json).
const t = createTranslator(() => store);
setConversationTranslator(t);
// The one budget of memory and CPU every local child process asks before it starts.
const processBudget = createProcessBudget({ report: error => report(t(String(error?.message || error))), onLoad: () => broadcast() });
let window, tray, store, eventServer, sshAuth, updateManager, quitting = false, updatesIpc, autoInstall, projectImageAuto, windowZoom, dashboardWindow = null;
const sessions = new Map();
const memberAvailability = createMemberAvailability({
  getRouting: () => routing, getAgents: () => agents, getClaudeRuntime: () => claudeRuntime,
  getProjectAccounts: () => projectAccounts, getClaudeAccounts: () => claudeAccounts, getCodexAccounts: () => codexAccounts,
  readSubscriptionLimits: projectId => readNativeSubscriptionLimits(projectId), adapterOf, onAvailabilityChange: refreshMemberPresence,
});
const memory = createMainMemory({ userData: app.getPath('userData'), report: message => report(t(message)), log: line => host.diagnosticLog?.record(line) });
const rooms = createRoomHistory({ userData: app.getPath('userData'), memory, legacyAgent: legacyRestoreAgent,
  readRoomRecords: (project, filter, cwd) => memory.openProjectMemory(project, 'room-records', filter, cwd),
  findTerminal: id => store?.findTerminal(id), loaded: () => host.workspaceLoaded, getSession: id => sessions.get(id), report, publish: packet => send('room:entries', packet) });
// Dispatched runs' facts and role sessions come from the project record (journal.jsonl is no longer read).
const runFacts = createRunFacts({ memory, userData: app.getPath('userData'), projectOf: terminalId => store?.findTerminal(terminalId)?.project || null });
useWorkerSessions(runFacts.workerSessions);
const readRoleReceipt = (cwd, id, bootstrap) => readDispatchReceipt({ locateTeam: (...args) => host.loadTeamLocator().locateTeam(...args),
  dispatch: require(path.join(integrationDir, 'dispatch.cjs')) }, cwd, id, bootstrap);
const { handoffFile, scrubProjectSkills, refreshHandoff, recordMemoryRound,
  prepareHandoff, reserveLeadHandoff, removeLeadHandoffs, sweepLeadHandoffs } =
  createProjectHandoff({ app, getStore: () => store, sessions, memory, report,
    readRoleReceipt, getRoleNoticeSender: () => host.roleNoticeSender });
const { setBranch, captureBranch: probeBranch, refreshBranch, getBranch, forgetBranch, remoteBranch } = createGitRuntime({ getProjects: () => store.projects, execFile, broadcast });
function captureBranch(project) { probeBranch(project); memory.sync(project); }
const projectGit = new ProjectGit(id => remoteFor(id));
const startupErrors = new Map();
const restorePlans = new Map();
let restoringPane;
const isStartupRestore = id => id === restoringPane;
function startRestored(id, start, options) {
  const previous = restoringPane;
  restoringPane = id;
  try { return start(id, options); } finally { restoringPane = previous; }
}
// A pane the startup restore opens: the router tells it from one the owner opens while it starts.
const restoreAtStartup = id => startRestored(id, restoreTerminal);
let startupRestores;
// The pane's startup restore, while it is still to come: the router holds a window's failed start for it.
const pendingStartupRestore = id => startupRestores?.pending(id);
// Whether the app is about to close for an update: it holds every turn then, and may stay after all.
let updating = false;
const refreshProxy = () => adoptSystemProxy({ session: electronSession.defaultSession }).catch(() => console.warn('System proxy unavailable'));
const { findProject, folderOf, publicState: readPublicState, reorderTerminals, disposeProjectTerminals } = createPublicState({
  app, t, sessions, startupErrors, restorePlans, getBranch, processBudget,
  get store() { return store; }, get windowZoom() { return windowZoom; },
  get localShell() { return localShell; }, get dispatchedOnly() { return dispatchedOnly; }, get disposeTerminal() { return disposeTerminal; },
  get nativeSessions() { return nativeSessions; }, get managerWork() { return host.managerWork; }, get carryOn() { return host.carryOn; },
});
const previewResources = new PreviewResources({ remote: project => remoteFor(project.id), getProjects: () => store?.projects || [] });
const { thumbnail, small, pictureOf, thumbnailProjectImage, pictureFrom, roomPreview } = createImageTools({ nativeImage, BrowserWindow, previewResources });
const { generatedPreview, projectImageCandidates } = createProjectPreviews({
  isGeneratedImage, fs, path, previewResources, listProjectImageCandidates, PROJECT_IMAGE_LIMITS, thumbnailProjectImage,
});
setThumbnailer(pictureOf, url => thumbnail(nativeImage.createFromDataURL(url)) || url);
setGeneratedPreview(item => generatedPreview(item, { projectId: null, cwd: path.dirname(item.savedPath) }));
const capturePage = require('./features/files/capture-page.cjs').createPageCapture(BrowserWindow);
const shrinkBytes = bytes => small(nativeImage.createFromBuffer(bytes));
const fileCard = createFileCards({ previews: previewResources, capture: capturePage, shrink: pictureOf, shrinkBytes });
const generatedImages = createGeneratedImages({ findProject, remoteFor: id => remoteFor(id), preview: generatedPreview, shrinkBytes, translate: t });
let stateTimer;
let runtimeDir;
let nativeSessions, claudeRuntime, dispatchControl, controlAddress;
const nativeSpecs = new Map();
const seatModelRuntimes = Object.fromEntries(adapters().map(({ manifest: { id } }) => [id, new Set()]));
const { prepareAskpass, cleanupAskpass } = createSshRuntime({ fs, execFileSync, tempDirectory: () => app.getPath('temp'), integrationDir });
let zshStartup;
let shellPathReady = Promise.resolve();
// The first looks for Claude Code and Codex, started as soon as the app is ready; terminals restored at start-up wait for both.
let claudeFirst = Promise.resolve(), codexFirst = Promise.resolve();
let activeTerminal = null;
let activeFileTree = null;
function setActiveTerminal(value) {
  const next = value ?? null;
  if (next === activeTerminal) return;
  activeTerminal = next;
  nativeSessions?.focusChanged?.(next);
}
let fileOperations, filesIpc;
let voiceManager;
let routing, teamEdits;
let attentionTimer;
const { refreshRoutingNotes, applyHeldLeads, claimModeNote, forgetModeNote } =
  createSessionPresentation({
    adapterOf, sessions, send, report, refreshRemoteRouting, updateDispatchSeats, updateBootstrapMode, updateBootstrapLead, t,
    get store() { return store; }, get routing() { return routing; }, get nativeSessions() { return nativeSessions; },
    get tellMode() { return tellMode; }, get tellRemoteRouting() { return tellRemoteRouting; },
  });

const { windowBackgroundColor, applyNativeTheme, updateStoreSettings, updateIndicators, trayImage,
  macMenu, trayMenu, showWindow, notifyCompletion, updateListener } = createWindowHost({
  nativeTheme, nativeImage, app, Menu, path, root, t, send, updateBootstrapBackground, sessions, report,
  get store() { return store; }, get window() { return window; }, get tray() { return tray; }, get updatesIpc() { return updatesIpc; }, get autoInstall() { return autoInstall; },
  get windowZoom() { return windowZoom; }, get updateManager() { return updateManager; },
  get dashboardWindow() { return dashboardWindow; },
  get requestQuit() { return requestQuit; }, get attentionTimer() { return attentionTimer; }, set attentionTimer(value) { attentionTimer = value; },
});
const { inspectClaude, checkClaude, checkCodex, checkManualInstalls } = createCliChecks({
  adapters, inspectClaudeExecutable, claudeState, codexState, codexLocator, get claudeLocator() { return claudeLocator; },
  get agents() { return agents; }, get claudeRuntime() { return claudeRuntime; },
});
const { allowEditorClose, allowTeamClose, affectsEditor, getEditorFile, registerEditorIpc, resetEditor } = createEditorGuard({ getWindow: () => window, showWindow, send, randomUUID, dialog, t });
const { confirmTerminalClose, requestQuit, liveTerminalCount, endingNotes } = createCloseGuards({ app, dialog, getWindow: () => window,
  sessions, findProject, allowEditorClose, allowTeamClose, t, setQuitting: value => { quitting = value; }, openRoles: ids => host.closeRoles.running(ids),
  leaveWaiting: () => nativeSessions?.leaveWaiting(),
  ending: processesEndWithApp ? {
    list: processJob.list,
    installing: () => !!agents.installing || Object.values(cliUpdates.state()).some(cli => cli.updating),
    roles: () => runningWork(host).reduce((sum, project) => sum + project.roles, 0),
  } : null });
// A removed project's Antigravity conversations go with it.
const projectData = createProjectData({ dataDir: app.getPath('userData'), projects: () => store.projects, loaded: () => isWorkspaceLoaded(store),
  ended: project => host.projectEnded(project), stopped: () => quitting, report: error => console.error('Antigravity folder of a removed project:', error) });
// The inboxes of a project's members outside Git: main makes the folder, and it goes with the project.
const teamFolders = createTeamFolders({ dataDir: app.getPath('userData'), projects: () => store.projects, projectOf: id => store.findTerminal(id)?.project,
  loaded: () => isWorkspaceLoaded(store), ended: project => host.projectEnded(project), stopped: () => quitting,
  report: error => console.error('Inbox folder of a project:', error) });
// The modules carved out of main read the app shell through `host` on every call, the way main's own functions read
// its scope, so its late values (the store, the event server, the native runtime) are current. Their functions join
// it, which is how they reach each other.
// Refresh pending room mail when an SSH channel becomes ready or reconnects.
class RoomRemoteConnection extends RemoteConnection {
  constructor(project, options, connect) {
    const onReady = options?.onReady;
    super(project, { ...options, translate: t, onReady: info => {
      onReady?.(info);
      const found = store?.findTerminal(project.id);
      if (found?.project?.id) void roomHost?.refreshRoom(found.project.id, project.id).catch(report);
    } }, connect);
  }
}

const heldMessages = createHeldMessages({ file: path.join(app.getPath('userData'), 'held-messages.json'), has: id => !!store.findTerminal(id),
  loaded: () => isWorkspaceLoaded(store), threadOf: id => store.findTerminal(id)?.record.restore?.threadId ?? null, report: error => console.error('Held messages:', error) });

const host = {
  heldMessages, processBudget, sessions, nativeSpecs, projectAccounts, claudeAccounts, codexAccounts, memberAvailability, randomUUID, send, broadcast, scheduleState, findProject, rooms, report,
  refreshMemberPresence, notifyCompletion, checkClaude, codexExecutable, codexLocator, scrubProjectSkills,
  refreshHandoff, recordMemoryRound, syncProjectCommits: memory.sync,
  appendRunSteps: memory.appendRunSteps,
  readRunView: (project, runId, cwd) => memory.openProjectMemory(project, 'run-view', { runId }, cwd),
  readRunState: (project, runId, cwd) => memory.openProjectMemory(project, 'run-state', { runId }, cwd),
  readRunFiles: (project, runId, cwd) => memory.openProjectMemory(project, 'run-facts', { runId, types: ['changed-files'] }, cwd),
  readRoleTask: (project, runId, cwd) => memory.openProjectMemory(project, 'room-handback', { runId }, cwd),
  prepareHandoff, reserveLeadHandoff, removeLeadHandoffs, runFacts, readRoleReceipt,
  bindRoleConversation: require('./features/agents/lead-runs.cjs').bindRoleConversation,
  readLeadHandback: (s, project, id) => require('./features/agents/lead-runs.cjs').readLeadHandback(s, project, id, {
    readStored: (project, filter, cwd) => memory.openProjectMemory(project, 'lead-role-result', filter, cwd),
    readArtifact: (folder, runId) => require(path.join(integrationDir, 'role-artifacts.cjs')).readRoleResultFile(folder, runId),
  }),
  projectFacts: (cwd, options) => require(path.join(integrationDir, 'project-facts.cjs')).projectFactsAsync(cwd, options),
  summarizeTask, rememberClaudeSource, claudeConfigDir, withoutAppImage, forgetModeNote,
  // Only an installed app's command can find the app beside it, so only that one goes on a pane's PATH. An AppImage's
  // command folder lies in its mount, which vanishes when the app quits; like the rest of the mount it stays out (withoutAppImage).
  createTerminalEnvironment: (source, bootstrapFile) => createTerminalEnvironment(source, bootstrapFile, { commands: app.isPackaged && !process.env.APPIMAGE ? path.join(integrationDir, 'bin') : null }), writeBootstrap, startupNote, READING_NOTE,
  handoffFile, withoutEmptyHandoff, integrationDir, platform: process.platform, teamFolders,
  dispatchRefused: reportDispatchRefusal, sameDirectory,
  get store() { return store; }, get quitting() { return quitting; }, get eventServer() { return eventServer; },
  get workspaceLoaded() { return isWorkspaceLoaded(store); },
  get controlAddress() { return controlAddress; }, set controlAddress(value) { controlAddress = value; },
  get claudeRuntime() { return claudeRuntime; }, set claudeRuntime(value) { claudeRuntime = value; },
  get shellPathReady() { return shellPathReady; },
  get runtimeDir() { return runtimeDir; }, get routing() { return routing; },
  ActionLog, adapterOf, adapters, AgentCalls, app, bashArguments, captureBranch, refreshBranch,
  CompletionWork, ConversationLog, dashboard, fs, InputGate, legacyRestoreAgent, linuxShell,
  macShell, onPath, os, path, prepareAskpass, PromptMarkers, PromptQueue, pty, quotaScope,
  remoteBranch, RemoteConnection: RoomRemoteConnection, removeBootstrap, restorePlans, retryFileOperation, shellEnvironment, startupErrors,
  t, terminalLocale, writeFileAtomic, zshEnvironment,
  get claudeFirst() { return claudeFirst; },
  get claudeLocator() { return claudeLocator; }, get cmdPath() { return cmdPath; }, get codexFirst() { return codexFirst; },
  get nativeSessions() { return nativeSessions; }, set nativeSessions(value) { nativeSessions = value; },
  get activeTerminal() { return activeTerminal; },
  get powershellPath() { return powershellPath; },
  get sshAuth() { return sshAuth; }, get zshStartup() { return zshStartup; },
  acceptShellEvent, createNativeUsage,
  get agents() { return agents; },
  claudeBackgroundEnvironment, createSdkLoader, electronNet, folderHistory, folderOf, generatedImages,
  isStartupRestore, startRestored, startsWithApp: id => startupRestores?.covers(id) === true, get updating() { return updating; },
  createNativeSessions: options => host.schedules.hearStops(attachedFiles.hearSends(carryOn.hearStops(createNativeSessions({
    ...options, heldMessages, processBudget, refreshProxy, sessionProxy, isStartupRestore, pendingStartupRestore })))),
  inspectClaude, listAgentCommands, netRequest, resolveClaudeExecutable, seatModelRuntimes, stderrTail, support, updateBootstrapLead,
  registerClaudeWorker(options) {
    registerRoleStarts({ control: options.control, processBudget });
    registerClaudeWorker({ ...options, processBudget });
    let factory;
    // A role's run names its pane; it shares the agy profile of the pane's project with the lead.
    registerAgyWorker({ processBudget, control: options.control, adapterOf, adapterOfModel, roleResultServer: options.roleResultServer,
      geminiDirOf: run => agyProfileDir({ dataDir: app.getPath('userData'), projectId: store?.findTerminal(run.projectId)?.project.id ?? run.projectId }),
      readRoleResult: (folder, id) => require(path.join(integrationDir, 'role-artifacts.cjs')).readRoleResultFile(folder, id),
      env: () => withoutAppImage(process.env),
      runtimeOf: async adapter => {
        const { id } = adapter.manifest;
        factory ??= Promise.resolve(adapter.native.load()).catch(error => { factory = null; throw error; });
        const createRuntime = await factory;
        let treeStopFailure;
        const provider = { create(spec, emit) {
          const runtime = createRuntime({ dataDir: app.getPath('userData'), clientVersion: app.getVersion(),
            onTreeStopFailure: error => { treeStopFailure = error; } }).create(spec, emit);
          const close = runtime.close.bind(runtime), release = projectData.hold(spec.geminiDir);
          runtime.close = async () => { await close(); if (treeStopFailure) throw treeStopFailure; release(); };
          return runtime;
        } };
        return bindNativeAdapters({ [id]: provider })(id).native;
      } });
  },
  updateDispatchLaunchSeats, updateDispatchSeats, writeSeatMap,
  get dispatchControl() { return dispatchControl; }, set dispatchControl(value) { dispatchControl = value; },
  loadDispatchControl: () => import('./features/agents/dispatch-control.cjs'),
  loadTeamLocator: () => require('./features/team/team-locate.cjs'),
  controlMemory: memory, loadDispatch: () => require(path.join(integrationDir, 'dispatch.cjs')),
  loadDispatchRegistration: () => require('./features/agents/dispatch-registration.cjs'),
  get safeStorage() { return require('electron').safeStorage; },
  createRemoteCodexProcess: remote => require('./features/ssh/codex-process.cjs').createRemoteCodexProcess(remote),
  createRemoteAgyProcess: (remote, options) => require('./features/ssh/codex-process.cjs').createRemoteAgyProcess(remote, options),
  createRemoteClaudeProcess: (remote, options, folder) => require('./features/ssh/codex-process.cjs').createRemoteClaudeProcess(remote, options, folder),
  createControlTunnels: options => require('./features/ssh/control-tunnel.cjs').createControlTunnels(options),
  roleResultServer: (runId, folder) => require(path.join(integrationDir, 'role-artifacts.cjs')).roleResultServer(path.join(integrationDir, 'dispatch.cjs'), runId, folder),
};
host.readLeadRoles = async (...args) => {
  const roles = await readLeadRoles(...args);
  const notices = await Promise.all(roles.map(async run => {
    if (!run.ownerMessageId || run.needsDecision || host.roomHost?.needsLeadNotice(run.id)) return run;
    try { return (await readRoleReceipt(run.cwd, run.id))?.needsDecision ? run : null; }
    catch { return null; }
  }));
  return notices.filter(Boolean);
};
host.leadPositions = createLeadPositions(host);
host.managerWork = createManagerWork(host, { folder: path.join(app.getPath('userData'), 'native-session', 'work'), userData: app.getPath('userData') });
host.letters = host.managerWork.hearLetters(host.leadPositions.hearLetters(createLetters({ folder: path.join(app.getPath('userData'), 'native-session', 'letters'), report })));
Object.assign(host, createTurnActivity(host), createSwitchHost(host), createHostInputs(host), createDispatchIntake(host));
Object.assign(host, createRoleNotices(host));
Object.assign(host, createTerminalLifecycle(host), createShellEvents(host), createNativeHost(host), createSshView(host));
const abnormalExit = createAbnormalExit({ file: path.join(app.getPath('userData'), 'open-app.json'), profile: app.getPath('userData'), installed, processJob, attached: processesEndWithApp,
  args: app.isPackaged ? [] : process.argv.slice(1).filter(arg => arg !== REOPENED_FLAG) });
process.once('exit', abnormalExit.leave);
const carryOn = createCarryOn({ host, heldMessages, file: path.join(app.getPath('userData'), 'carry-on.json'), version: app.getVersion(),
  keeps: abnormalExit.enabled, ended: abnormalExit.ended, closedAt: abnormalExit.closedAt });
Object.assign(host, { carryOn, goesOn: carryOn.goesOn, pendingStartupRestore });
const attachedFiles = createAttachedFiles({ profile: app.getPath('userData'), findProject, remoteFor: id => remoteFor(id), send, translate: t,
  waiting: () => [...sessions.keys()].flatMap(id => heldMessages.unsent(id)).map(({ text }) => text).join('\n') });
host.rememberNativeInput = attachedFiles.hearInput(carryOn.hearOwner(host.rememberNativeInput));
const wakeLead = (terminalId, project, notice) => host.deliverSystemNotice(sessions.get(terminalId), project, notice);
host.ciWatch = createCiWatch({ report, wakeLead,
  syncCi: ({ project, cwd, sha, limit, details }) => memory.openProjectMemory(project, 'ci', { sha, limit, details }, cwd) });
host.schedules = createSchedules({ folder: path.join(app.getPath('userData'), 'schedules'), report, wakeLead,
  store: { get projects() { return store.projects; }, findTerminal: id => store.findTerminal(id) },
  rest: id => routing?.seatsInfo(store.findTerminal(id)?.project.id)?.conductor === true ? nativeSessions?.rest(id) ?? null : null,
  isStopped: id => host.positionStopped(id) || carryOn.holds(id) || nativeSessions?.isOwnerStopped(id) === true, hasNotice: (id, key) => host.hasRoleNotice(id, { id: key, kind: 'system' }) });
host.rememberNativeInput = host.schedules.hearInput(host.rememberNativeInput);
const { initializeNativeSessions, registerUnavailableNative, tellMode, tellRemoteRouting } = host;
const { onEvent, dispatchedOnly, resolveIntervention, stopRemoteRun, interveneRemoteRun, launchRemoteRun, readRemoteWriters, readRemoteReceipt,
  uploadRemoteImages, stashBrokerImages, clearBrokerImages } = host;
const { firstLooksSettled, remoteFor, localShell, restoreTerminal, startTerminal, disposeTerminal } = host;
const { clearDispatchAccount, disposeDispatchInbox } = host;
const { readNativeSubscriptionLimits } = host;
const clipboardWrites = new ClipboardWrites();
const powershellPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const cmdPath = process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
function send(channel, ...args) {
  memberAvailability.observeWindowMessage(channel);
  if (!window || window.isDestroyed() || window.webContents?.isDestroyed?.()) return false;
  window.webContents.send(channel, ...args);
  return true;
}
let presenceTimer, presenceDeadlineTimer, presenceDeadline = Infinity, leadPresence = null, lastWindowAppearance = '', voicePrepareTimer, voiceSegments;
function refreshMemberPresence() {
  if (!window || quitting || presenceTimer) return;
  presenceTimer = setTimeout(() => {
    presenceTimer = null;
    if (!quitting && memberAvailability.toldDiffers((...question) => host.memberPresence(routing.seatsInfo(...question, true), ...question))) send('routing:changed');
  }, 150);
  presenceTimer.unref();
}
function refreshMemberPresenceAt(at) {
  const remaining = at - Date.now();
  if (at >= presenceDeadline || !Number.isFinite(remaining) || remaining <= 0 || remaining > 2 ** 31 - 1) return;
  clearTimeout(presenceDeadlineTimer);
  presenceDeadline = at;
  presenceDeadlineTimer = setTimeout(() => {
    presenceDeadline = Infinity;
    refreshMemberPresence();
  }, remaining);
  presenceDeadlineTimer.unref();
}
// One Claude Code locator for the native path (claude-runtime/BOUNDARY.md).
const claudeLocator = createLocator({ storedPath });
const agyInstall = adapterOf('agy')?.install;
const agents = new AgentsManager({ storedPath,
  onChange: state => { send('agents:changed', state); routing?.agentsChanged(); }, translate: t,
  claude: () => claudeLocator.peek(), refreshClaude: () => checkClaude('refresh'), codex: () => codexLocator.peek(), refreshCodex: () => checkCodex('scan'),
  agy: agyInstall?.peek, refreshAgy: agyInstall?.refresh });
// Published CLI releases, checked in the background after startup; an update runs only on the owner's click, never while a local session or role of that CLI runs.
const cliUpdates = createCliUpdates({ agents, translate: t, onChange: state => send('cli-updates:changed', state),
  fetch: (url, options) => electronNet.fetch(url, options), programs: { claude: () => claudeLocator.peek()?.native?.path, codex: () => codexLocator.peek()?.file },
  busy: agent => [...sessions.values()].some(s => s.agent === agent && s.cliActive && s.status !== 'exited' && store.findTerminal(s.terminalId)?.project.kind !== 'ssh'),
  roles: agent => AgentCalls.runningRole(sessions, agent) });
function checkLeadPresence() {
  let changed = !leadPresence || sessions.size !== leadPresence.size;
  if (!changed) {
    for (const [id, session] of sessions) {
      const remote = session.remoteConnection || session.terminal;
      const open = remote?.connected === true && !remote.closed;
      const prev = leadPresence.get(id);
      if (!prev || prev.agent !== session.agent || prev.cliActive !== session.cliActive
        || prev.exited !== (session.status === 'exited') || prev.bootstrap !== !!session.bootstrapFile || prev.open !== open) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return;
  const previous = leadPresence;
  const next = new Map();
  for (const [id, session] of sessions) {
    const remote = session.remoteConnection || session.terminal;
    const open = remote?.connected === true && !remote.closed;
    next.set(id, { agent: session.agent, cliActive: session.cliActive, exited: session.status === 'exited', bootstrap: !!session.bootstrapFile, open });
  }
  leadPresence = next;
  refreshMemberPresence();
  for (const [id, session] of sessions) {
    const curr = next.get(id), prev = previous?.get(id);
    if (!curr.cliActive || curr.exited || !curr.open) continue;
    if (prev && prev.open && prev.cliActive && !prev.exited && prev.agent === curr.agent && prev.bootstrap === curr.bootstrap) continue;
    void roomHost?.refreshRoom(session.projectId, id).catch(report);
  }
}
function syncSecondaryWindows() {
  const appearance = `${store?.settings?.language ?? ''}\0${windowZoom?.percent ?? 100}`;
  if (appearance === lastWindowAppearance) return;
  lastWindowAppearance = appearance;
  dashboardWindow?.sync();
}
const stateBroadcaster = createStateBroadcaster({
  send,
  publicState,
  delta: true,
  report,
  checkLeadStates: () => { checkLeadPresence(); applyHeldLeads(); routing?.readNewLists(); },
  syncWindows: syncSecondaryWindows,
  syncWatchers: () => { if (!routing) return false; routing.syncWatchers(); return true; },
  projectKey: () => JSON.stringify((store?.projects || []).map(p => [p.id, p.kind, p.path])),
  updateIndicators: () => updateIndicators(),
  isQuitting: () => quitting,
});
function broadcast() { stateBroadcaster.broadcast(); }
function scheduleState() { stateBroadcaster.scheduleState(); }
function report(error) { send('app:error', String(error?.message || error)); }

// The notice is for whoever starts the roles: the manager where the project has two positions, else the lead. The page puts it into its language (NativeToast).
function rolePermissionsNotice() {
  const pending = store.pendingRolePermissionsNotice;
  if (!pending) return null;
  const manager = positionPanes(store.projects.find(project => project.id === pending.projectId))?.manager;
  return { ...pending, terminalId: manager ?? pending.terminalId,
    message: manager ? '角色现在和工程经理使用同一账号和权限运行，可以联网；提交和推送仍由工程经理负责。' : '角色现在和总指挥使用同一账号和权限运行，可以联网；提交和推送仍由总指挥负责。' };
}
function publicState() { return { ...readPublicState(), rolePermissionsNotice: rolePermissionsNotice() }; }

const pushControl = (runId, control) => dispatchControl?.pushControl(runId, control);
// Same non-stopping inbox as an intervention, without recording the program's input as the owner's words.
const reminders = createInterventions({ resolve: resolveIntervention, pushControl, teamFolder: teamFolders.folderOf });
host.roleWaits = createRoleWaits({
  teamOf: (projectId, terminalId) => routing.seatsInfo(projectId, terminalId),
  readRoleReceipt, readRunView: host.readRunView, settleRoleDelivery: host.settleRoleDelivery,
  readRoleWaits(folder, runId) {
    // The project root comes from the admitted call, never from a file the role can edit.
    for (const { calls } of sessions.values()) {
      const call = calls?.local && calls.byId(`dispatch:${runId}`);
      if (call) return require(path.join(integrationDir, 'role-artifacts.cjs')).readRoleWaits(folder, runId, call.cwd);
    }
  },
  processAlive: AgentCalls.alive,
  fileSize: file => require(path.join(integrationDir, 'role-artifacts.cjs')).roleLogSize(file),
  remindRole: reminders.interveneAgent, wakeLead, hasRoleNotice: host.hasRoleNotice, markRoleNotice: host.markRoleNotice,
  report: error => console.warn('Role wait notice failed:', error.code ?? error.message),
});
const interventions = createInterventions({ resolve: resolveIntervention, pushControl, teamFolder: teamFolders.folderOf, facts: runFacts,
  noteInput: (target, messageId, message) => sessions.get(target.terminalId)?.calls?.ownerInput(target.callId, messageId, message),
  onControl: (target, receipt, stopping) => {
    const project = store.findTerminal(target.terminalId)?.project;
    if (project) memory.recordControl(project, target, receipt, stopping);
  },
  stopRemote: stopRemoteRun, interveneRemote: interveneRemoteRun,
  sendDirect: async () => { throw new Error('该子代理没有直达控制通道。'); } });
host.memberPresence = (info, projectId, terminalId) => {
  const project = store?.projects.find(project => project.id === (projectId ?? store.findTerminal(terminalId)?.project?.id));
  const decorated = withMemberPresence(info, project, terminalId, sessions, memberAvailability.presence,
    () => claudeRuntime?.route().billing === 'api');
  for (const role of [...decorated?.roles ?? [], ...decorated?.currentRoles ?? []]) refreshMemberPresenceAt(role.presence?.resetsAt);
  return decorated;
};
const turnHold = createTurnHold(host);
function holdTurns(options) {
  const resume = turnHold.hold(options);
  updating = true;
  return () => { updating = false; resume(); };
}
const roomHost = createRoomHost({ history: rooms, memory, integrationDir, routing: () => routing, memberPresence: (...question) => turnHold.seen(host.memberPresence(...question)), send, report,
  previewImage: src => (window && !window.isDestroyed() ? roomPreview(window.webContents, src) : Promise.reject(new Error('无法读取群聊图片，请重新附图。'))), claimModeNote,
  intervene: interventions.interveneRoom, stop: interventions.stopAgent, readReceipt: readRoleReceipt, translate: t,
  remoteLaunch: (room, payload) => launchRemoteRun(room.terminalId, payload),
  remoteWriters: (room, cwd) => readRemoteWriters(room.terminalId, cwd),
  remoteReceipt: (room, cwd, runId) => readRemoteReceipt(room.terminalId, cwd, runId),
  remoteImages: (room, images) => uploadRemoteImages(room.terminalId, images),
  stashImages: (room, runId, refId, images, options) => stashBrokerImages(room.terminalId, runId, refId, images, options),
  clearImages: (room, runId, refId) => clearBrokerImages(room?.terminalId, runId, refId) });
roomHost.send = attachedFiles.hearRoom(roomHost.send);
host.roomHost = roomHost;
const { openInitial, takeLaunchProject } = registerLaunchRequests({
  app, t, report, broadcast, showWindow, get store() { return store; }, get projectImageAuto() { return projectImageAuto; },
});
// Clicking the Dock icon brings back a window that was closed to the menu bar.
app.on('activate', () => showWindow());
app.whenReady()
  .then(async () => {
    if (process.platform === 'darwin' && !app.isPackaged && !process.env.AGENTRIX_DATA_DIR) app.dock.setIcon(path.join(root, 'assets/icon-mac.png'));
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    // Before any terminal or agent starts: they inherit the system proxy only through process.env.
    await refreshProxy();
    const shellIcon = prepareWindowIcon({ app, shell, root, installed, appUserModelId, relaunchDisplayName });
    const shellIntegration = prepareShellIntegration({ app, integrationDir, agents });
    zshStartup = shellIntegration.startup; shellPathReady = shellIntegration.ready;
    // Claude Code and Codex are looked for now, again once a macOS or Linux login shell has given its PATH, and when the
    // window comes back at most once a minute, so one installed meanwhile is found without a restart.
    claudeFirst = checkClaude('refresh').catch(() => {});
    codexFirst = checkCodex('refresh').catch(() => {});
    const manualInstalls = shellPathReady.then(() => checkManualInstalls()).catch(report);
    if (process.platform !== 'win32') void shellPathReady.then(() => Promise.all([checkClaude('refresh'), checkCodex('refresh')])).catch(() => {});
    app.on('browser-window-focus', () => {
      checkClaude('focus').catch(() => {}); checkCodex('focus').catch(() => {}); checkManualInstalls('focus')
        // Nothing tells of a sign-in to a CLI whose list the lead waits for.
        .then(() => routing?.readLeadLists()).catch(report);
    });
    store = new WorkspaceStore(path.join(app.getPath('userData'), 'workspace.json'), { report });
    // A pane closed just before the last exit ends its conversation chain here, before reopening it clears the close mark.
    await rooms.recoverClosed(store.projects).catch(report);
    startupRestores = createStartupRestores(store);
    // While the project list cannot be read, no pane is known, so the record is neither read nor written.
    if (isWorkspaceLoaded(store)) ownerDecisionsOf(sessions).keepIn({ file: path.join(app.getPath('userData'), 'owner-questions.json'),
      listFile: path.join(app.getPath('userData'), 'owner-question-list.json'),
      has: id => !!store.findTerminal(id), closing: () => quitting, report: error => console.error('Owner questions:', error) });
    if (abnormalExit.notice) store.warnings.push(abnormalExit.notice);
    void host.warmRoleNotices();
    const createProbes = runtimes => createModelProbes({
      app, path, fs, seatModelRuntimes: runtimes, agents, adapters, processBudget, spawn: require('node:child_process').spawn, codexExecutable, report,
      loadCodexProbe: () => import('./features/codex-app-server/index.cjs'),
      probeCodex: options => probeCodex({ ...options, processBudget }), probeClaude: options => probeClaude({ ...options, processBudget }),
      createSdkLoader, resolveClaudeExecutable, claudeLocator, netRequest, electronNet,
      get apiEnvironment() { return claudeSdk().apiEnvironment; }, get listModels() { return claudeSdk().listModels; },
      get claudeRuntime() { return claudeRuntime; },
    });
    // The same probes without the open sessions, which still run the program they were started with.
    const noSessions = Object.fromEntries(Object.entries(seatModelRuntimes).map(([id, { probeGate }]) => [id, Object.assign(new Set(), { probeGate })]));
    routing = new RoutingStore({ dataDir: app.getPath('userData'), guideFile: path.join(app.isPackaged ? process.resourcesPath : path.join(root, 'resources'), 'routing', 'model-routing.md'),
      modelProbes: createProbes(seatModelRuntimes), freshProbes: createProbes(noSessions),
      roleStarting: () => [...sessions.values()].some(s => [...s.calls?.calls.values() ?? []].some(call => call.starting && !call.done)),
      readRemoteModels: (id, agent) => nativeSessions.remoteModels(id, agent),
      checkRemote: (id, agent) => nativeSessions.remoteCheck(id, agent),
      seatSession: id => {
        const session = sessions.get(id), spec = nativeSpecs.get(id);
        if (!session || session.status === 'exited' || !session.cliActive) return null;
        const confirmed = session.agentSettings;
        const confirmedLead = confirmed && (confirmed.model != null || confirmed.effort != null || confirmed.fast != null)
          ? { agent: session.agent || null, model: confirmed.model ?? null, effort: confirmed.effort ?? null, fast: confirmed.fast ?? null }
          : null;
        return { projectId: session.projectId, sessionId: session.skillSessionId || spec?.sessionId || session.sessionId,
          appliedRouting: session.remoteConnection?.appliedRouting, confirmedLead, switchState: session.switchState || null };
      },
      getProjects: () => store.projects, loaded: () => isWorkspaceLoaded(store), getAgents: () => agents.cliStates(), getUsedSeats: runFacts.readUsedSeats, getUsedSeatsAsync: runFacts.readUsedSeatsAsync,
      positionOf: (projectId, terminalId) => positionOf(store.projects.find(project => project.id === projectId), terminalId),
      changed: (leadMoves, savedProjectId) => {
        // Before the leads hear of the save: a pane that goes is told nothing, and a new one starts with it.
        host.leadPositions.matchSaved(savedProjectId);
        const refreshed = refreshRoutingNotes(leadMoves, savedProjectId);
        send('routing:changed');
        // A mode switch changes which sub-agents are listed as members.
        scheduleState();
        return refreshed;
      }, report, translate: t,
      routingNote: () => routingNote(app.getPath('userData')) });
    routing.syncWatchers();
    teamEdits = createTeamEdits({ dataDir: app.getPath('userData'), routing: () => routing, rooms: roomHost, translate: t, report,
      pendingChecks: host.pendingChecks,
      calls: projectId => [...sessions.values()].filter(s => s.projectId === projectId).flatMap(s => [...s.calls?.calls.values() ?? []]),
      decisions: ownerDecisionsOf(sessions), sessionOf: id => sessions.get(id), wakeLead });
    Object.assign(host, { editTeam: teamEdits.edit, showTeamQuestions: teamEdits.showQuestions, tellTeam: teamEdits.tell });
    teamEdits.showQuestions();
    Promise.all([codexFirst, manualInstalls]).then(() => {
      routing.readLeadLists();
      return routing.modelCatalog.refresh('startup');
    }).catch(report);
    projectImageAuto = autoProjectImages({ createProjectImageAuto, store, projectImageCandidates, broadcast, get quitting() { return quitting; } });
    openInitial(process.argv, process.cwd());
    voiceManager = new VoiceManager({ directory: voiceDirectory, model: store.settings.voiceModel, fetcher: (url, options) => electronNet.fetch(url, options), changed: state => send('voice:state', state) });
    // Download the offline model in the background after installation so dictation works on first use.
    // Waits for startup and session restore first; isolated test profiles skip the 239 MB download.
    if (!process.env.AGENTRIX_DATA_DIR) voicePrepareTimer = setTimeout(() => { if (!quitting) voiceManager.prepare().catch(() => {}); }, 8000);
    fileOperations = new FileOperations({ integrationDir, cacheRoot: path.join(app.getPath('userData'), 'file-clipboard'), remote: remoteFor, clipboardWrites,
      trash: filename => shell.trashItem(filename),
      confirmDelete: async (project, paths) => (await dialog.showMessageBox(window, { type: 'question', title: t('删除文件'), message: t('删除 {count} 个文件或文件夹？', { count: paths.length }),
        detail: `${paths.slice(0, 5).join('\n')}${paths.length > 5 ? '\n…' : ''}\n\n${project.kind === 'ssh' ? t('远程文件会被永久删除。') : t('本地文件会移入回收站。')}`,
        buttons: [t('取消'), t('删除')], defaultId: 0, cancelId: 0 })).response === 1,
      progress: value => filesIpc.setProgress(value),
    });
    runtimeDir = fs.mkdtempSync(path.join(app.getPath('userData'), 'runtime-'));
    require('./features/agents/dispatch-control.cjs').recordMainProcess(runtimeDir);
    cleanStaleRuntimeFolders({ fs, path, retryFileOperation, report: error => console.error('Runtime cleanup:', error) }, app.getPath('userData'), runtimeDir);
    eventServer = await createEventServer(onEvent);
    await startNativeWithWarnings({
      store, start: initializeNativeSessions, report: error => console.error('Native session startup:', error),
      recover: () => recoveryWarnings(path.join(app.getPath('userData'), 'native-session'), true),
    });
    sshAuth = await new SSHAuthServer(queue => send('ssh:auth-changed', queue)).start();
    updateManager = new UpdateManager({
      updater: isInstalledBuild(app.isPackaged, process.execPath) ? require('electron-updater').autoUpdater : null,
      channel: store.settings.updateChannel, betaAgreement: store.settings.betaAgreement, autoUpdate: store.settings.autoUpdate,
      version: app.getVersion(), distribution: distributionOf({ isPackaged: app.isPackaged, platform: process.platform, installed }), onChange: updateListener(),
      startOutside: (installer, version) => processJob.startUpdate({ installer, version, profile: app.getPath('userData') }), endOutside: processJob.endUpdate,
    });
    registerAppProtocols({ protocol, root, electronNet, previewResources, t });
    const { listen, handle } = createIpcAdapter({ ipcMain, getWindow: () => window, devUrl, t, report });
    registerCliUpdatesIpc({ handle, cliUpdates });
    attachedFiles.register(handle);
    handle('routing:team-change', teamEdits.answer);
    listen('app:role-permissions-notice-shown', terminalId => {
      if (rolePermissionsNotice()?.terminalId === terminalId) store.acknowledgeRolePermissionsNotice(store.pendingRolePermissionsNotice.terminalId);
    });
    listen('shortcuts:recording', active => setShortcutRecording(window?.webContents, active === true));
    listen('native:warm', terminalId => { if (validNativeId(terminalId)) void nativeSessions?.warm?.(terminalId); });
    const typedDraftsFile = path.join(app.getPath('userData'), 'typed-drafts.json');
    const typedDrafts = createTypedDrafts({ file: typedDraftsFile, has: id => !!store.findTerminal(id), loaded: () => isWorkspaceLoaded(store),
      talked: id => !!store.findTerminal(id)?.record.restore?.threadId, report: error => console.error('Typed drafts:', error) });
    host.typedDrafts = typedDrafts;
    heldMessages.returnUnopened(id => !!pendingStartupRestore(id), typedDrafts.giveBack);
    heldMessages.readStanding(typedDrafts.stands);
    const restart = registerApplicationIpc({
      createIpcAdapter, ipcMain, devUrl, t, report, registerUnavailableNative, registerRoutingIpc, routing, dialog, store,
      registerAgentsIpc, agents, shell, openOutside: processJob.openOutside, sessions, findProject, dashboard, interventions,
      registerSshIpc, getSSHInfo, sshAuth, startTerminal, ownerStartsTerminal: host.ownerStartsTerminal, startupErrors, broadcast,
      registerUpdatesIpc: deps => registerUpdatesIpc({ ...deps, allowTeamClose }), updateManager, updateStoreSettings,
      allowEditorClose, liveTerminalCount, endingNotes,
      registerFilesIpc: deps => registerFilesIpc({ ...deps, handle: host.turnFiles.hearSaves(deps.handle), dialog, app, getWindow: () => window }),
      remoteFor, fileOperations, clipboardWrites, clipboard, previewResources, affectsEditor,
      send, registerGitIpc, projectGit, setBranch, registerVoiceIpc, voiceManager, registerEditorIpc, registerNativeIpc, registerClipboardIpc,
      registerWindowIpc, registerWorkspaceIpc, requestQuit, AgentCalls,
      publicState: () => { stateBroadcaster.reset(); return publicState(); },
      projectImageAuto, fs, projectData, teamFolders, schedules: host.schedules,
      takeLaunchProject, getEditorFile, confirmTerminalClose, disposeProjectTerminals,
      projectAccounts, codexAccounts, clearDispatchAccount, ciWatch: host.ciWatch, forgetBranch, reorderTerminals, projectImageCandidates, restorePlans, fileCard, folderOf,
      remoteImage, registerImageIpc, app, nativeImage, isGeneratedImage, documentText, path, root, showWindow, saveDialogOptions,
      saveTarget, adapterOf, folderHistory, nativeSpecs,
      registerTerminalIpc: deps => registerTerminalIpc({ ...deps, getPage: () => (window && !window.isDestroyed() ? window.webContents : undefined) }),
      handoffFile, disposeTerminal, scheduleState, roleNoticeSender: host.roleNoticeSender,
      typedDrafts, heldMessages, draftsFile: typedDraftsFile, holdTurns, openRoles: ids => host.closeRoles.running(ids),
      leadPositions: { split: host.leadPositions.splitAndOpen, join: host.leadPositions.join }, letters: host.letters, stopManager: host.stopManager, resumeTask: host.resumeTask, goOn: carryOn.goOn,
      rooms, roomHost, memberPresence: (info, ...question) => memberAvailability.tell(host.memberPresence(info, ...question), ...question), waitStuckRole: host.waitStuckRole,
      registerMemoryIpc, openProjectMemory: memory.openProjectMemory, releaseProjectMemory: memory.releaseProject, recordGrade: memory.recordGrade, syncProjectCommits: memory.sync,
      get window() { return window; }, get nativeSessions() { return nativeSessions; },
      get attentionTimer() { return attentionTimer; }, set attentionTimer(value) { attentionTimer = value; },
      get quitting() { return quitting; }, set quitting(value) { carryOn.installing(value); quitting = value; },
      set updatesIpc(value) { updatesIpc = value; }, set filesIpc(value) { filesIpc = value; }, set voiceSegments(value) { voiceSegments = value; },
      get activeTerminal() { return activeTerminal; }, set activeTerminal(value) { setActiveTerminal(value); },
      get activeFileTree() { return activeFileTree; }, set activeFileTree(value) { activeFileTree = value; },
    });
    // As with the update check itself, a test profile installs nothing by itself.
    autoInstall = createAutoInstall({ file: path.join(app.getPath('userData'), 'auto-install.json'), updateManager, updatesIpc, ...restart,
      enabled: () => store.settings.autoUpdate && !process.env.AGENTRIX_DATA_DIR,
      windowPlace: () => { const stood = windowPlace(window); return stood && { ...stood, front: window.isFocused() }; } });
    registerAutoInstallIpc({ handle, autoInstall });
    const openAs = autoInstall.openAs ?? abnormalExit.openAs;
    const windowStartup = {
      // One the owner had in front comes back there, without the focus: with no windows listed it is put behind none.
      openAs, desktopCapturer: openAs?.front ? { getSources: async () => [] } : desktopCapturer,
      store, applyNativeTheme,
      t, send, broadcast, appUserModelId, relaunchDisplayName, app, root, registerWindowZoom, screen, createDashboard, BrowserWindow,
      ipcMain, devUrl, dashboard, windowBackgroundColor, registerWindowContents, Menu,
      clipboard, previewResources, pictureFrom, registerWindowLifecycle, requestQuit, report, updateIndicators,
      resetRenderer: page => { detachTerminalViews(sessions, page); setActiveTerminal(null); activeFileTree = null; resetEditor(); stateBroadcaster.reset(); },
      log: line => host.diagnosticLog?.record(line), showRendererFailure: () => dialog.showErrorBox(t('Kapelo 窗口反复崩溃'), t('已停止自动重载。请退出并重新打开 Kapelo。')),
      Tray, trayImage, trayMenu, showWindow, macMenu, captureBranch,
      get updateManager() { return updateManager; }, get window() { return window; }, set window(value) { window = value; },
      get windowZoom() { return windowZoom; }, set windowZoom(value) { windowZoom = value; },
      set dashboardWindow(value) { dashboardWindow = value; },
      get tray() { return tray; }, set tray(value) { tray = value; },
      get activeTerminal() { return activeTerminal; }, get activeFileTree() { return activeFileTree; },
      get quitting() { return quitting; }, set quitting(value) { quitting = value; },
      get updatesIpc() { return updatesIpc; }, get attentionTimer() { return attentionTimer; },
    };
    openMainWindow(windowStartup, shellIcon);
    // The main window closes only as the app quits, and once it has closed nothing holds that up any more.
    for (const event of ['closed', 'session-end']) window.on(event, abnormalExit.leave);
    // Windows shuts down without a before-quit.
    window.on('session-end', () => { carryOn.closing(); nativeSessions?.leaveWaiting(); });
    window.webContents.prependListener('did-finish-load', () => stateBroadcaster.reset());
    const installPages = new Set(adapters().flatMap(({ manifest: { install } }) =>
      install.commands && install.page.startsWith('https://') ? [install.page] : []));
    if (installPages.size) window.webContents.setWindowOpenHandler(({ url }) => {
      if (installPages.has(url)) void processJob.openOutside(url).catch(report);
      return { action: 'deny' };
    });
    await loadMainWindow(windowStartup);
    void abnormalExit.watch();
    for (const project of store.projects) projectImageAuto.enqueue(project);
    updateIndicators();
    if (!process.env.AGENTRIX_DATA_DIR) updateManager.start();
    cliUpdates.start();
    sweepLeadHandoffs();
    projectData.startSweep();
    teamFolders.startSweep();
    try {
      // The temp folder is shared: a test profile never sweeps it.
      if (!process.env.AGENTRIX_DATA_DIR) require('./features/claude-sdk/settings-sweep.cjs').startSettingsSweep();
      require('./app/role-sweep.cjs').startRoleSweep({ app, sessions, isQuitting: () => quitting,
        sweep: (dir, opts) => require(path.join(integrationDir, 'role-artifacts.cjs')).sweepRoleArtifacts(dir, opts) });
    } catch (error) { report(error); }
    await firstLooksSettled();
    restoreTerminals({ store, restorePlans, startupErrors, broadcast, isQuitting: () => quitting,
      startTerminal: restoreAtStartup, startupRestores });
    host.leadPositions.start();
    carryOn.start();
    host.schedules.start();
    heldMessages.start(() => nativeSessions);
    void host.pruneOrphanRoleNotices(store.projects.flatMap(projectTerminalIds)).catch(report);
  }).catch(error => startFailed({ quitting, leave: abnormalExit.leave, dialog, t, app }, error));
registerQuit({
  app, platform: process.platform, showWindow, requestQuit, disposeDispatchInbox, projectAccounts, codexAccounts, claudeAccounts,
  report: error => { console.error('Shutdown cleanup:', error); report(error); },
  keepWork: carryOn.closing, sessions, disposeTerminal, cleanupAskpass, fs, path, retryFileOperation, dashboard, ciWatch: host.ciWatch, schedules: host.schedules,
  flushRestore: () => store?.flushRestore(),
  flushRooms: rooms.flush,
  flushMemory: memory.flush,
  cliUpdates, disposeSessionFiles, roomHost,
  endLeaving,
  closeRemoteLinks: () => remoteConnection.closeAllLinks?.({ force: true }),
  clearTimers: () => { stateBroadcaster.dispose(); processBudget.close(); for (const timer of [presenceTimer, presenceDeadlineTimer, voicePrepareTimer]) clearTimeout(timer); },
  get quitting() { return quitting; }, set quitting(value) { quitting = value; },
  get window() { return window; }, get dashboardWindow() { return dashboardWindow; },
  get attentionTimer() { return attentionTimer; }, get voiceManager() { return voiceManager; }, get fileOperations() { return fileOperations; },
  get routing() { return routing; }, get nativeSessions() { return nativeSessions; }, get claudeRuntime() { return claudeRuntime; },
  get updateManager() { return updateManager; }, get updatesIpc() { return updatesIpc; },
  get stateTimer() { return stateTimer; }, set stateTimer(value) { stateTimer = value; },
  get voiceSegments() { return voiceSegments; },
  get sshAuth() { return sshAuth; }, get eventServer() { return eventServer; },
  get dispatchControl() { return dispatchControl; }, get tray() { return tray; }, get runtimeDir() { return runtimeDir; },
});
app.on('window-all-closed', () => { if (quitting) app.quit(); });
