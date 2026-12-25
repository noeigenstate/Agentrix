const { contextBridge, ipcRenderer, webUtils } = require('electron');
// Pending reads outlive explorer mounts so remounts and FilePopup share the same IPC request.
const pendingDirectoryReads = new Map();
// One ipcRenderer listener per channel, added with its first callback and removed with its last. Main sends every terminal's packets on one
// channel; a callback that names its terminal (only: { id, sessionId }) is handed that terminal's alone, so a packet crosses into the page once,
// for its own pane, and not once for every pane. Callbacks hear a packet in the order they subscribed.
const channels = new Map();
const wants = (only, data) => !only || data?.id === only.id && data.sessionId === only.sessionId;
const listen = (channel, callback, only) => {
  if (!channels.has(channel)) {
    const subscribers = new Set();
    const listener = (_event, data) => { for (const each of [...subscribers]) if (wants(each.only, data)) each.callback(data); };
    channels.set(channel, { subscribers, listener });
    ipcRenderer.on(channel, listener);
  }
  const { subscribers, listener } = channels.get(channel), subscriber = { callback, only };
  subscribers.add(subscriber);
  return () => {
    if (!subscribers.delete(subscriber) || subscribers.size) return;
    channels.delete(channel);
    ipcRenderer.removeListener(channel, listener);
  };
};
// Single urgent native events arrive on `native:event`; cross-session batches arrive on `native:events` and are
// decoded here in order so the renderer bridge keeps one `onEvent(event)` shape.
const nativeEventSubscribers = new Set();
// A listener that fails on one event is reported and costs neither the rest of the batch nor the other listeners.
const deliverNativeEvent = data => {
  for (const each of [...nativeEventSubscribers]) {
    if (!nativeEventSubscribers.has(each)) continue;
    try { each.callback(data); } catch (error) { queueMicrotask(() => { throw error; }); }
  }
};
const onNativeEvent = (_event, data) => deliverNativeEvent(data);
const onNativeEvents = (_event, batch) => {
  if (!Array.isArray(batch)) return;
  for (const data of batch) deliverNativeEvent(data);
};
const listenNativeEvents = callback => {
  const subscriber = { callback };
  if (!nativeEventSubscribers.size) {
    ipcRenderer.on('native:event', onNativeEvent);
    ipcRenderer.on('native:events', onNativeEvents);
  }
  nativeEventSubscribers.add(subscriber);
  return () => {
    if (!nativeEventSubscribers.delete(subscriber) || nativeEventSubscribers.size) return;
    ipcRenderer.removeListener('native:event', onNativeEvent);
    ipcRenderer.removeListener('native:events', onNativeEvents);
  };
};
// A terminal call answers with main's plain boolean, and rejects with main's message when the terminal itself failed it.
const terminalCall = (channel, ...args) => ipcRenderer.invoke(channel, ...args)
  .then(result => result.ok ? result.value : Promise.reject(new Error(result.error)));
// A team memory call rejects with main's message when main refused it, so the owner's panel always shows the failure.
const memoryCall = channel => (projectId, input = {}) => ipcRenderer.invoke(channel, projectId, input)
  .then(result => result.ok ? result.value : Promise.reject(new Error(result.error)));

contextBridge.exposeInMainWorld('agentrix', {
  room: {
    history: (projectId, terminalId, cursor, limit) => ipcRenderer.invoke('room:history', projectId, terminalId, cursor, limit),
    members: (projectId, terminalId) => ipcRenderer.invoke('room:members', projectId, terminalId),
    send: (projectId, terminalId, input) => ipcRenderer.invoke('room:send', projectId, terminalId, input),
    withdraw: (projectId, terminalId, messageId, target) => ipcRenderer.invoke('room:withdraw', projectId, terminalId, messageId, target),
    stopAndResume: (projectId, terminalId, runId) => ipcRenderer.invoke('room:stop-and-resume', projectId, terminalId, runId),
    entries: (projectId, terminalId) => ipcRenderer.invoke('room:entries', projectId, terminalId),
    onEntries: callback => listen('room:entries', callback),
  },
  nativeSession: {
    start: (terminalId, options) => ipcRenderer.invoke('native:start', terminalId, options),
    resume: (terminalId, options) => ipcRenderer.invoke('native:resume', terminalId, options),
    openPrevious: (terminalId, changeId) => ipcRenderer.invoke('native:open-previous', terminalId, changeId),
    history: (terminalId, agent) => ipcRenderer.invoke('native:history', terminalId, agent),
    remoteModels: (terminalId, agent) => ipcRenderer.invoke('native:remote-models', terminalId, agent),
    send: (terminalId, runtimeSessionId, clientMessageId, text, images) => ipcRenderer.invoke('native:send', terminalId, runtimeSessionId, clientMessageId, text, images),
    interrupt: (terminalId, runtimeSessionId, options) => ipcRenderer.invoke('native:interrupt', terminalId, runtimeSessionId, options),
    stop: (terminalId, runtimeSessionId) => ipcRenderer.invoke('native:stop', terminalId, runtimeSessionId),
    answer: (terminalId, runtimeSessionId, requestId, answer) => ipcRenderer.invoke('native:answer', terminalId, runtimeSessionId, requestId, answer),
    snapshot: terminalId => ipcRenderer.invoke('native:snapshot', terminalId),
    historyPage: (terminalId, runtimeSessionId, request) => ipcRenderer.invoke('native:history-page', terminalId, runtimeSessionId, request),
    commands: (terminalId, runtimeSessionId) => ipcRenderer.invoke('native:commands', terminalId, runtimeSessionId),
    runOptions: (terminalId, runtimeSessionId, patch) => ipcRenderer.invoke('native:run-options', terminalId, runtimeSessionId, patch)
      .then(result => result.ok && result.value?.code === 'routing-owned' ? result.value : result),
    newConversation: (terminalId, runtimeSessionId) => ipcRenderer.invoke('native:new-conversation', terminalId, runtimeSessionId),
    shell: (terminalId, runtimeSessionId, clientMessageId, command) => ipcRenderer.invoke('native:shell', terminalId, runtimeSessionId, clientMessageId, command),
    onEvent: listenNativeEvents,
    onUsageChanged: callback => listen('agents:usage-changed', callback),
    getSettings: () => ipcRenderer.invoke('native:settings-get'),
    setSettings: patch => ipcRenderer.invoke('native:settings-set', patch),
    keySave: key => ipcRenderer.invoke('native:key-save', key),
    keyClear: () => ipcRenderer.invoke('native:key-clear'),
    keyStatus: () => ipcRenderer.invoke('native:key-status'),
    usage: projectId => ipcRenderer.invoke('native:usage', projectId),
    testConnection: projectId => ipcRenderer.invoke('native:test-connection', projectId),
  },
  getState: () => ipcRenderer.invoke('workspace:state'),
  onMenuCommand: callback => listen('menu:command', callback),
  setTitlebarState: state => ipcRenderer.send('titlebar:state', state),
  onTitlebarNavigate: callback => listen('titlebar:navigate', callback),
  gradeDelivery: grade => ipcRenderer.invoke('dashboard:grade', grade),
  openDashboard: () => ipcRenderer.invoke('dashboard:open'),
  openLab: () => ipcRenderer.invoke('lab:open'),
  getAgents: () => ipcRenderer.invoke('agents:status'),
  installAgent: agent => ipcRenderer.invoke('agents:install', agent),
  openNode: () => ipcRenderer.invoke('agents:open-node'),
  onAgents: callback => listen('agents:changed', callback),
  getCliUpdates: () => ipcRenderer.invoke('cli-updates:state'),
  checkCliUpdates: () => ipcRenderer.invoke('cli-updates:check'),
  updateCli: agent => ipcRenderer.invoke('cli-updates:update', agent),
  onCliUpdates: callback => listen('cli-updates:changed', callback),
  getUpdateState: () => ipcRenderer.invoke('updates:state'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  setUpdateChannel: (channel, agreementVersion) => ipcRenderer.invoke('updates:set-channel', channel, agreementVersion),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  openDownloadPage: () => ipcRenderer.invoke('updates:download-page'),
  openProjectPage: page => ipcRenderer.invoke('updates:open-page', page),
  onUpdateState: callback => listen('updates:changed', callback),
  addProjects: () => ipcRenderer.invoke('workspace:add'),
  takeLaunchProject: () => ipcRenderer.invoke('workspace:launch-project'),
  getRecentProjects:() => ipcRenderer.invoke('workspace:recent'),
  addRecentProject: folder => ipcRenderer.invoke('workspace:add-recent', folder),
  forgetRecentProject: folder => ipcRenderer.invoke('workspace:forget-recent', folder),
  clearRecentProjects: () => ipcRenderer.invoke('workspace:clear-recent'),
  getRecentSSH: () => ipcRenderer.invoke('workspace:recent-ssh'),
  forgetRecentSSH: (host, folder) => ipcRenderer.invoke('workspace:forget-recent-ssh', host, folder),
  clearRecentSSH: () => ipcRenderer.invoke('workspace:clear-recent-ssh'),
  addSSHProject: input => ipcRenderer.invoke('workspace:add-ssh', input),
  getSSHInfo: () => ipcRenderer.invoke('ssh:info'),
  getSSHAuth: () => ipcRenderer.invoke('ssh:auth-pending'),
  answerSSHAuth: (id, answer) => ipcRenderer.invoke('ssh:auth-answer', id, answer),
  onSSHAuth: callback => listen('ssh:auth-changed', callback),
  removeProject: (id, ask) => ipcRenderer.invoke('workspace:remove', id, ask === true),
  reorderProjects: ids => ipcRenderer.invoke('workspace:reorder', ids),
  setProjectImage: (id, image, mode) => ipcRenderer.invoke('workspace:set-project-image', id, image, mode),
  listProjectImageCandidates: id => ipcRenderer.invoke('workspace:project-image-candidates', id),
  reorderTerminals: (projectId, ids) => ipcRenderer.invoke('workspace:reorder-terminals', projectId, ids),
  acknowledge: id => ipcRenderer.invoke('workspace:acknowledge', id),
  settings: patch => ipcRenderer.invoke('workspace:settings', patch),
  listDirectory: (id, relativePath = '', offset = 0) => {
    const key = JSON.stringify([id, relativePath, offset]);
    if (pendingDirectoryReads.has(key)) return pendingDirectoryReads.get(key);
    const read = ipcRenderer.invoke('project:directory', id, relativePath, offset).finally(() => pendingDirectoryReads.delete(key));
    pendingDirectoryReads.set(key, read);
    return read;
  },
  findFiles: (projectId, query) => ipcRenderer.invoke('project:findFiles', projectId, query),
  gitStatus: id => ipcRenderer.invoke('project:git-status', id),
  gitHistory: (id, offset = 0) => ipcRenderer.invoke('project:git-history', id, offset),
  gitFiles: (id, hash) => ipcRenderer.invoke('project:git-files', id, hash),
  gitDiff: (id, path, options) => ipcRenderer.invoke('project:git-diff', id, path, options),
  gitApply: (id, patch, options) => ipcRenderer.invoke('project:git-apply', id, patch, options),
  confirmGitRevert: (id, path, count) => ipcRenderer.invoke('project:git-confirm-revert', id, path, count),
  createEntry: (id, directory, name, kind) => ipcRenderer.invoke('project:create-entry', id, directory, name, kind),
  renameEntry: (id, relative, name) => ipcRenderer.invoke('project:rename-entry', id, relative, name),
  deleteEntries: (id, paths) => ipcRenderer.invoke('project:delete-entries', id, paths),
  copyEntries: (id, paths) => ipcRenderer.invoke('project:copy-entries', id, paths),
  copyPaths: (id, paths, format) => ipcRenderer.invoke('project:copy-paths', id, paths, format),
  revealEntry: (id, path) => ipcRenderer.invoke('project:reveal-entry', id, path),
  revealPath: (id, path) => ipcRenderer.invoke('project:reveal-path', id, path),
  downloadRemoteFile: (id, relativePath) => ipcRenderer.invoke('project:download-entry', id, relativePath),
  getFilePath: file => {
    try { return webUtils.getPathForFile(file) || ''; }
    catch { return ''; }
  },
  pickUploadLocal: (id, kind) => ipcRenderer.invoke('project:upload-pick', id, kind),
  uploadRemoteEntries: (id, directory, localPaths, options) => ipcRenderer.invoke('project:upload-entries', id, directory, localPaths, options),
  downloadRemoteEntries: (id, relativePaths, options) => ipcRenderer.invoke('project:download-entries', id, relativePaths, options),
  pasteEntries: (id, directory, options) => ipcRenderer.invoke('project:paste-entries', id, directory, options),
  fileTreeFocus: (id, focused) => ipcRenderer.send('files:focus', id, focused),
  shortcutRecording: active => ipcRenderer.send('shortcuts:recording', active === true),
  getFileProgress: () => ipcRenderer.invoke('files:progress'),
  onFileProgress: callback => listen('files:progress', callback),
  cancelFileOperation: () => ipcRenderer.invoke('files:cancel'),
  getVoiceState: () => ipcRenderer.invoke('voice:state'),
  prepareVoice: () => ipcRenderer.invoke('voice:prepare'),
  warmVoice: () => ipcRenderer.invoke('voice:warm'),
  transcribe: (audio, options) => ipcRenderer.invoke('voice:transcribe', audio, options),
  transcribeVoice: (audio, options) => ipcRenderer.invoke('voice:transcribe', audio, options),
  transcribeVoiceSegment: (sessionId, seq, audio, options) => ipcRenderer.invoke('voice:segment', sessionId, seq, audio, options),
  finishVoiceSession: (sessionId, tailAudio, options) => ipcRenderer.invoke('voice:finish', sessionId, tailAudio, options),
  cancelVoiceSession: sessionId => ipcRenderer.invoke('voice:cancel', sessionId),
  onVoiceState: callback => listen('voice:state', callback),
  prepareVoiceCorrector: id => ipcRenderer.invoke('voice:prepareCorrector', id),
  cancelVoiceCorrector: () => ipcRenderer.invoke('voice:cancelCorrector'),
  onVoiceCorrected: callback => listen('voice:corrected', callback),
  pasteTerminal: (id, text, sessionId) => ipcRenderer.invoke('terminal:paste', id, text, sessionId),
  onTerminalPaste: (callback, only) => listen('terminal:paste', callback, only),
  readFile: (id, relativePath, page = 0) => ipcRenderer.invoke('project:file', id, relativePath, page),
  fileState: (id, relativePath, revision) => ipcRenderer.invoke('project:file-state', id, relativePath, revision),
  saveFile: (id, relativePath, pageIndex, revision, content) => ipcRenderer.invoke('project:save-file', id, relativePath, pageIndex, revision, content),
  confirmEditorClose: filename => ipcRenderer.invoke('editor:confirm-close', filename),
  editorDirty: (dirty, id, filename) => ipcRenderer.send('editor:dirty', dirty, id, filename),
  onEditorClose: callback => listen('editor:request-close', callback),
  editorCloseResult: (id, accepted) => ipcRenderer.send('editor:close-result', id, accepted),
  closePreview: id => ipcRenderer.invoke('project:preview-close', id),
  openLink: (id, target) => ipcRenderer.invoke('project:open-link', id, target),
  linkPath: (id, target) => ipcRenderer.invoke('project:link-path', id, target),
  openVideo: (id, relativePath) => ipcRenderer.invoke('project:open-video', id, relativePath),
  revealProject: id => ipcRenderer.invoke('project:reveal', id),
  startTerminal: id => ipcRenderer.invoke('terminal:start', id),
  addTerminal: (id, start) => ipcRenderer.invoke('terminal:add', id, start),
  closeTerminal: id => ipcRenderer.invoke('terminal:close', id),
  restartTerminal: id => ipcRenderer.invoke('terminal:restart', id),
  restartProject: id => ipcRenderer.invoke('terminal:restartProject', id),
  attachTerminal: (id, view) => ipcRenderer.invoke('terminal:attach', id, view),
  terminalSnapshotParsed: (id, view) => ipcRenderer.send('terminal:parsed', id, view),
  terminalPacketParsed: (id, view, seq) => ipcRenderer.send('terminal:packet-parsed', id, view, seq),
  detachTerminal: (id, view) => ipcRenderer.send('terminal:detach', id, view),
  writeTerminal: (id, data, reply, sessionId, pasteId) => ipcRenderer.send('terminal:write', id, data, reply, sessionId, pasteId),
  holdTerminal: (id, view, pasteId) => terminalCall('terminal:hold', id, view, pasteId),
  syncTerminal: (id, sessionId, pasteId, text) => terminalCall('terminal:sync', id, sessionId, pasteId, text),
  resizeTerminal: (id, cols, rows, sessionId) => terminalCall('terminal:resize', id, cols, rows, sessionId),
  copy: text => ipcRenderer.invoke('clipboard:copy', text),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  terminalFocus: (id, focused) => ipcRenderer.send('terminal:focus', id, focused),
  onState: callback => listen('workspace:changed', callback),
  onTerminalData: (callback, only) => listen('terminal:data', callback, only),
  onTerminalSize: (callback, only) => listen('terminal:size', callback, only),
  onFocusProject: callback => listen('project:focus', callback),
  onError: callback => listen('app:error', callback),
  acknowledgeRolePermissionsNotice: terminalId => ipcRenderer.send('app:role-permissions-notice-shown', terminalId),
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  toggleFullScreen: () => ipcRenderer.send('window:fullscreen'),
  isFullScreen: () => ipcRenderer.invoke('window:is-fullscreen'),
  onFullScreen: callback => listen('window:fullscreen-changed', callback),
  onFrameEscape: callback => listen('window:frame-escape', callback),
  callFile: (terminalId, callId, kind) => ipcRenderer.invoke('agents:callFile', terminalId, callId, kind)
    .then(result => result.ok ? result.value : { ok: false, code: 'refused' }),
  // One run's record, steps and progress for the member window; null when it is unknown or cannot be read now.
  runView: (projectId, runId) => ipcRenderer.invoke('memory:run-view', projectId, runId).then(result => result.ok ? result.value : null),
  onRunSteps: callback => listen('run-steps:changed', callback),
  // The owner's view of team memory: the entries and the owner's rules, and the only changes the owner makes to them.
  teamMemory: {
    entries: memoryCall('memory:entries'),
    confirm: memoryCall('memory:entry-confirm'),
    lock: memoryCall('memory:entry-lock'),
    unlock: memoryCall('memory:entry-unlock'),
    invalidate: memoryCall('memory:entry-invalidate'),
    rules: memoryCall('memory:rules'),
    saveRule: memoryCall('memory:rule-save'),
    revokeRule: memoryCall('memory:rule-revoke'),
  },
  interveneAgent: (terminalId, callId, text) => ipcRenderer.invoke('agents:intervene', terminalId, callId, text),
  stopAgent: (terminalId, callId) => ipcRenderer.invoke('agents:stop', terminalId, callId),
  waitStuckRole: (projectId, runId) => ipcRenderer.invoke('agents:wait-stuck-role', projectId, runId),
  agentImage: (file, projectId) => ipcRenderer.invoke('agent:image', file, projectId),
  saveImageAs: (file, projectId) => ipcRenderer.invoke('agent:saveImageAs', file, projectId),
  agentDocument: (id, file) => ipcRenderer.invoke('agent:document', id, file),
  saveImage: (id, bytes, type) => ipcRenderer.invoke('agent:saveImage', id, bytes, type),
  clipboardImage: id => ipcRenderer.invoke('agent:clipboardImage', id),
  fileCard: (id, file) => ipcRenderer.invoke('project:card', id, file),
  routingSeats: (projectId, terminalId) => ipcRenderer.invoke('routing:seats', projectId, terminalId).then(r => r.ok ? r.value : Promise.reject(new Error(r.error))),
  refreshRouting: (projectId, terminalId, reason = 'manual') => ipcRenderer.invoke('routing:refresh', projectId, terminalId, reason).then(r => r.ok ? r.value : Promise.reject(new Error(r.error))),
  saveRouting: (scope, projectId, config, base) =>
    ipcRenderer.invoke('routing:save', scope, projectId, config, base)
      .then(r => r.ok ? r.value : Promise.reject(new Error(r.error))),
  resolveRouting: (projectId, action, digest) =>
    ipcRenderer.invoke('routing:resolve', projectId, action, digest)
      .then(r => r.ok ? r.value : Promise.reject(new Error(r.error))),
  onRouting: callback => listen('routing:changed', () => callback()),
  close: () => ipcRenderer.send('window:close'),
  quit: () => ipcRenderer.invoke('app:quit'),
});
