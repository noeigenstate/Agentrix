const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { normalizeSSH, remoteFolder } = require('./ssh-config.cjs');
const { CODEX_PERMISSIONS } = require('./codex-permissions.cjs');
const { AGY_PERMISSIONS } = require('./agy-permissions.mjs');
const { CLAUDE_PERMISSIONS, DEFAULT_CLAUDE_PERMISSIONS } = require('./claude-permissions.mjs');
const { sanitizeProjectSvg, projectSvgInk } = require('./project-svg.cjs');
const { VOICE_MODEL_IDS, VOICE_GPU_MODES, VOICE_CORRECTORS, DEFAULT_MODEL: DEFAULT_VOICE_MODEL } = require('./voice.cjs');
const { steps: UI_ZOOM_STEPS } = require('./window-zoom.json');
const { retryFileOperation } = require('./file-retry.cjs');
const { writeFileAtomic } = require('./atomic-write.cjs');
const { adapterOf, legacyRestoreAgent } = require('./features/cli-adapters/registry.cjs');
const { validModel, EFFORT } = require('./features/routing/seat-rules.mjs');
const { POSITIONS, positionPanes } = require('./shared/positions.mjs');

const hasFocusedQuota = agent => !!adapterOf(agent)?.usage?.focusedLimits;

// Local folders once opened as projects, newest first, so a removed project can be added again in one click.
const HISTORY_LIMIT = 30;
const WORKSPACE_VERSION = 2;
const folderKey = folder => process.platform === 'win32' ? folder.toLowerCase() : folder;
// Why a folder cannot be opened as a project, in words; the code stays for whoever reads it. A network folder that does not answer has no code of its own.
function folderFailure(folder, error) {
  const { code } = error, gone = ['ENOENT', 'ENOTDIR'].includes(code) && !/^[\\/]{2}/.test(folder);
  const message = ['EACCES', 'EPERM'].includes(code) ? '没有权限打开这个文件夹，所以没有添加。'
    : gone ? '找不到这个文件夹，所以没有添加。它可能已被移动或删除。'
    : '打不开这个文件夹，所以没有添加。它所在的网络位置或磁盘可能连不上，请检查后再试。';
  return Object.assign(new Error(message, { cause: error }), { code });
}
function cleanHistory(input) {
  const seen = new Set();
  return (Array.isArray(input) ? input : []).filter(item => {
    if (!item || typeof item.path !== 'string' || item.path.length > 4096 || !path.isAbsolute(item.path) || seen.has(folderKey(item.path))) return false;
    seen.add(folderKey(item.path)); return true;
  }).slice(0, HISTORY_LIMIT).map(item => ({ path: item.path, name: String(item.name || path.basename(item.path) || item.path).slice(0, 120), lastOpenedAt: Number.isSafeInteger(item.lastOpenedAt) ? item.lastOpenedAt : 0 }));
}

// SSH projects once opened, the same way: the host and remote folder, to add again in one click (connecting anew).
// A project saved with a slash at its folder's end keeps that path; it is compared without.
const sshKey = item => `${item.host}\n${remoteFolder(item.path)}`;
function cleanSSHHistory(input) {
  const seen = new Set();
  return (Array.isArray(input) ? input : []).flatMap(item => {
    let connection;
    try { connection = normalizeSSH({ host: item?.host, path: item?.path }); } catch { return []; }
    if (seen.has(sshKey(connection))) return [];
    seen.add(sshKey(connection));
    return [{ host: connection.host, path: connection.path, name: String(item.name || connection.host).slice(0, 120), lastOpenedAt: Number.isSafeInteger(item.lastOpenedAt) ? item.lastOpenedAt : 0 }];
  }).slice(0, HISTORY_LIMIT);
}

// An absent agent restores the legacy default. Only non-default values are stored.
const restorePolicy = agent => adapterOf(agent || legacyRestoreAgent)?.nativePolicy;
const validTransport = (agent, transport) => typeof transport === 'string' && restorePolicy(agent)?.transport === transport;
function restoredOptions(agent, value) {
  if (!restorePolicy(agent)?.rememberModelOptions || !value || !validModel(value.model)) return null;
  return { model: value.model, effort: typeof value.effort === 'string' && EFFORT.test(value.effort) ? value.effort : null };
}
function agentFields(restore) {
  const agent = restore?.agent, modelOptions = restoredOptions(agent, restore?.nativeModelOptions);
  return {
    ...(agent !== legacyRestoreAgent && adapterOf(agent) ? { agent } : {}),
    ...(restore?.interrupted === true ? { interrupted: true } : {}),
    ...(validTransport(agent, restore?.nativeTransport) ? { nativeTransport: restore.nativeTransport } : {}),
    ...(restore?.threadId && modelOptions && { nativeModelOptions: modelOptions }),
  };
}

// What the owner chose with /permissions for single conversations, by thread. A value this app does not know counts as the strictest it knows.
function cleanThreadPermissions(input) {
  const rows = input && typeof input === 'object' ? Object.entries(input) : [];
  return new Map(rows.filter(([thread]) => /^[a-f\d-]{36}$/i.test(thread)).map(([thread, value]) => [thread, CODEX_PERMISSIONS.includes(value) ? value : 'ask']));
}

function pendingLeadSwitchOf(restore, kind) {
  const { fromAgent, toAgent } = restore?.pendingLeadSwitch ?? {};
  if (kind === 'ssh' || restore?.terminal !== true || restore.codex !== true || fromAgent !== (restore.agent || legacyRestoreAgent)
    || fromAgent === toAgent || !adapterOf(fromAgent)?.nativePolicy || !adapterOf(toAgent)?.nativePolicy) return null;
  return { fromAgent, toAgent };
}

function cleanRestore(input, kind) {
  const pendingLeadSwitch = pendingLeadSwitchOf(input, kind);
  return {
    terminal: input?.terminal === true, codex: input?.codex === true,
    cwd: typeof input?.cwd === 'string' && (kind === 'ssh' ? input.cwd.startsWith('/') : path.isAbsolute(input.cwd)) ? input.cwd : null,
    ...(/^[a-f\d-]{36}$/i.test(input?.threadId || '') ? { threadId: input.threadId } : {}),
    ...agentFields(input),
    ...(pendingLeadSwitch && { pendingLeadSwitch }),
  };
}

// Nothing runs while the workspace loads: a local project whose first pane is closed opens its one conversation pane as the conversation in the
// project's folder, not as the shell last used there. An SSH pane opens its terminal first (features/ssh/view.cjs).
function openAsConversation(project) {
  const [pane, other] = project.terminals.filter(item => !item.ownerShell);
  if (project.kind === 'ssh' || !project.primaryTerminalClosed || !pane || other) return false;
  const { terminal, codex, nativeTransport, threadId, cwd } = pane.restore;
  if (!terminal || codex || nativeTransport) return false;
  pane.restore = { ...pane.restore, terminal: false, cwd: threadId ? cwd : null };
  return true;
}

// The panes of a local project's two positions as saved, null when they are not two panes it has: one lead then, and the panes stay.
function cleanPositions({ kind, id, positions, terminals }) {
  const ids = POSITIONS.map(position => positions?.[position]), panes = new Set([id, ...terminals.map(item => item.id)]);
  if (kind === 'ssh' || new Set(ids).size !== ids.length || !ids.every(pane => panes.has(pane))) return null;
  return Object.fromEntries(POSITIONS.map((position, index) => [position, ids[index]]));
}

// Where the window opens: the decisions to make (the home page) or the grid of projects. Isolated test profiles
// open on the grid they exercise unless they ask for the home page.
const DEFAULT_START = process.env.AGENTRIX_DATA_DIR && process.env.AGENTRIX_TEST_HOME !== '1' ? 'workspace' : 'decisions';
// Isolated test profiles keep pixel layouts exact at 100 % unless they choose 自动 themselves (a test machine's small
// display would otherwise shrink every layout under test).
const DEFAULT_ZOOM = process.env.AGENTRIX_DATA_DIR && process.env.AGENTRIX_TEST_ZOOM !== 'auto' ? 100 : null;
const defaults = {
  startView: DEFAULT_START, terminalRenderer: 'gpu', autoSave: true, activityPane: true,
  language: 'en', shortcuts: {}, guideVersion: '', shell: 'powershell', closeToTray: true,
  explorerCollapsed: false, hideTreeNoise: false, fontSize: 12, terminalFontWeight: 400, terminalFontFamily: '', terminalCjkFontFamily: '', userAvatar: '',
  restoreSessions: true, focusAnimation: 'smooth', uiZoom: DEFAULT_ZOOM, voiceModel: DEFAULT_VOICE_MODEL, voiceHotwords: '', voiceGpuMode: 'auto', voiceCorrector: 'off',
  updateChannel: 'stable', betaAgreement: null, autoUpdate: false,
  codexPermissions: 'full', agyPermissions: 'full', claudePermissions: DEFAULT_CLAUDE_PERMISSIONS, claudeBackgroundTasks: false,
};

// Keyboard shortcuts the user changed, by action; defaults live in the window (src/features/shortcuts/shortcuts.ts).
// "Ctrl+Shift+F": Ctrl, Alt and Shift in that order, then one letter, digit, F-key or punctuation key.
// The user's picture is a small data URL made in the window (256x256 WebP, about 20 KB); anything else is dropped.
const AVATAR_URL = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const AVATAR_MAX_LENGTH = 200_000;
const VOICE_HOTWORDS_MAX = 500;
const PROJECT_IMAGE_MODES = new Set(['auto', 'custom', 'number']);
const SHORTCUT_ACTIONS = ['search', 'addProject', 'voice', 'overview', 'decisions', 'explorer', 'settings', 'nextProject', 'previousProject', 'projectAbove', 'projectBelow', 'maximize', 'fullscreen', 'newTerminal', 'removeProject'];
const SHORTCUT = /^(?:(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:F(?:[1-9]|1[0-2]))|(?=Ctrl\+|Alt\+)(?:Ctrl\+)?(?:Alt\+)?(?:Shift\+)?(?:[A-Z0-9,./;'[\]\\=`-]|Space|Tab|Enter|Left|Right|Up|Down))$/;
function cleanShortcuts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return Object.fromEntries(SHORTCUT_ACTIONS.filter(action => typeof input[action] === 'string' && SHORTCUT.test(input[action])).map(action => [action, input[action]]));
}

// Persist only bounded raster snapshots or canonical static SVGs, never external paths.
function validProjectImage(input) {
  if (typeof input === 'string' && input.startsWith('data:image/svg+xml;')) return sanitizeProjectSvg(input) === input;
  if (typeof input !== 'string' || input.length > AVATAR_MAX_LENGTH || !AVATAR_URL.test(input)) return false;
  const [type, data] = input.slice(5).split(';base64,');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) return false;
  const chunk = bytes.toString('ascii', 12, 16);
  if (type === 'image/png') return bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && chunk === 'IHDR';
  if (type === 'image/jpeg') return bytes.length >= 20 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217;
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) + 8 !== bytes.length || bytes.toString('ascii', 8, 12) !== 'WEBP') return false;
  return ['VP8 ', 'VP8L'].includes(chunk) || chunk === 'VP8X' && bytes.length >= 30 && !(bytes[20] & 2);
}

// SVGs saved while the retired light theme was on hold #181818 as the ink fallback; keep them on load without rewriting the file.
function validPersistedProjectImage(input) {
  if (validProjectImage(input)) return true;
  if (typeof input !== 'string' || !input.startsWith('data:image/svg+xml;')) return false;
  const normalized = projectSvgInk(input);
  return normalized !== input && sanitizeProjectSvg(input) === normalized;
}

// What new native Codex sessions may do (codex-permissions.cjs). A missing or unknown value (an older workspace.json) is 'full'.

function cleanSettings(input = {}) {
  return {
    claudeBackgroundTasks: input.claudeBackgroundTasks === true,
    codexPermissions: CODEX_PERMISSIONS.includes(input.codexPermissions) ? input.codexPermissions : defaults.codexPermissions,
    agyPermissions: AGY_PERMISSIONS.includes(input.agyPermissions) ? input.agyPermissions : defaults.agyPermissions,
    claudePermissions: CLAUDE_PERMISSIONS.includes(input.claudePermissions) ? input.claudePermissions : defaults.claudePermissions,
    updateChannel: ['stable', 'beta'].includes(input.updateChannel) ? input.updateChannel : defaults.updateChannel,
    betaAgreement: typeof input.betaAgreement === 'string' && input.betaAgreement.length > 0 && input.betaAgreement.length <= 80 && input.betaAgreement === input.betaAgreement.trim() && !/[\u0000-\u001f\u007f]/.test(input.betaAgreement) ? input.betaAgreement : defaults.betaAgreement,
    fontSize: Number.isInteger(input.fontSize) && input.fontSize >= 10 && input.fontSize <= 20 ? input.fontSize : defaults.fontSize,
    terminalFontWeight: [400, 500, 600].includes(input.terminalFontWeight) ? input.terminalFontWeight : defaults.terminalFontWeight,
    terminalFontFamily: typeof input.terminalFontFamily === 'string' && input.terminalFontFamily.length <= 80 && !/[\u0000-\u001f\u007f]/.test(input.terminalFontFamily) ? input.terminalFontFamily.trim() : defaults.terminalFontFamily,
    terminalCjkFontFamily: typeof input.terminalCjkFontFamily === 'string' && input.terminalCjkFontFamily.length <= 80 && !/[\u0000-\u001f\u007f]/.test(input.terminalCjkFontFamily) ? input.terminalCjkFontFamily.trim() : defaults.terminalCjkFontFamily,
    userAvatar: typeof input.userAvatar === 'string' && input.userAvatar.length <= AVATAR_MAX_LENGTH && AVATAR_URL.test(input.userAvatar) ? input.userAvatar : defaults.userAvatar,
    focusAnimation: ['smooth', 'system', 'off'].includes(input.focusAnimation) ? input.focusAnimation : defaults.focusAnimation,
    uiZoom: input.uiZoom === null || UI_ZOOM_STEPS.includes(input.uiZoom) ? input.uiZoom : defaults.uiZoom,
    startView: ['decisions', 'workspace'].includes(input.startView) ? input.startView : defaults.startView,
    language: ['zh', 'en'].includes(input.language) ? input.language : defaults.language,
    terminalRenderer: input.terminalRenderer === 'dom' ? 'dom' : 'gpu',
    // The offline recognizer for dictation (voice.cjs).
    voiceModel: VOICE_MODEL_IDS.includes(input.voiceModel) ? input.voiceModel : defaults.voiceModel,
    // Recognition and correction on the graphics card when one is usable ('auto'), or only on the processor.
    voiceGpuMode: VOICE_GPU_MODES.includes(input.voiceGpuMode) ? input.voiceGpuMode : defaults.voiceGpuMode,
    // The local model that corrects recognized text (features/voice/corrector.cjs), or 'off'.
    voiceCorrector: VOICE_CORRECTORS.includes(input.voiceCorrector) ? input.voiceCorrector : defaults.voiceCorrector,
    // The user's own dictation terms, comma or line separated (features/voice/hotwords.cjs).
    voiceHotwords: typeof input.voiceHotwords === 'string' ? input.voiceHotwords.trim().slice(0, VOICE_HOTWORDS_MAX) : defaults.voiceHotwords,
    shortcuts: cleanShortcuts(input.shortcuts),
    // Local terminals: PowerShell or Command Prompt on Windows, Bash or zsh on macOS and Linux. Until chosen,
    // macOS uses Bash and Linux the login shell's kind. SSH projects always use Bash on the server.
    shell: ['cmd', 'bash', 'zsh'].includes(input.shell) ? input.shell : 'powershell',
    // The app version whose usage guide was last shown; a newer version shows it again.
    guideVersion: typeof input.guideVersion === 'string' && /^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(input.guideVersion) ? input.guideVersion : '',
    rolePermissionsNoticeSeen: input.rolePermissionsNoticeSeen === true,
    // Spoken completion phrase; empty uses the built-in phrases. {项目} or {project} is the project name.
    ...Object.fromEntries(['closeToTray', 'explorerCollapsed', 'hideTreeNoise', 'restoreSessions', 'autoSave', 'activityPane', 'autoUpdate'].map(key => [key, typeof input[key] === 'boolean' ? input[key] : defaults[key]])),
  };
}

function readWorkspace(filename, warn) {
  let content;
  try { content = retryFileOperation(() => fs.readFileSync(filename), { read: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') warn(`工作区配置无法读取（${error.code || 'IO'}），本次启动不会写入：${filename}`);
    return undefined;
  }
  let value;
  try { value = JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')); }
  catch {
    const backup = `${filename}.unreadable-${Date.now()}-${randomUUID()}`;
    try {
      writeFileAtomic(backup, content, undefined, { flush: true });
      warn(`工作区配置损坏，本次启动不会写入。备份已保存到：${backup}`);
    } catch (error) {
      warn(`工作区配置损坏，备份失败（${error.code || 'IO'}）。本次启动会保留原文件：${filename}`);
    }
    return undefined;
  }
  if (value?.version !== WORKSPACE_VERSION || !Array.isArray(value.projects)) {
    warn(Number.isSafeInteger(value?.version) && value.version > WORKSPACE_VERSION
      ? `工作区配置版本 ${value.version} 比当前程序支持的版本更新，本次启动不会写入：${filename}`
      : `工作区配置格式不受支持，本次启动不会写入：${filename}`);
    return undefined;
  }
  return value;
}

function completionChanges(project, expected, { acknowledge = false } = {}) {
  const unread = acknowledge ? 0 : project.unread;
  if (project.completionArmed !== expected || project.unread !== unread) return { completionArmed: expected, unread };
}

class WorkspaceStore {
  // The paths of the local projects removed since the app started, in order: a folder that answers later is not added again (locate).
  #removed = [];
  // macOS only: each folder added since the app started, as it was found, for one asked for at the same time in another spelling.
  #found = new Map();
  constructor(filename, { report = console.error } = {}) {
    this.filename = filename;
    this.projects = [];
    this.history = [];
    this.sshHistory = [];
    this.threadPermissions = new Map();
    this.rolePermissionsNoticeTerminal = null;
    this.settings = { ...defaults, rolePermissionsNoticeSeen: false };
    this.warnings = [];
    this.readOnly = false;
    this.report = report;
    const refuseWrite = warning => { this.readOnly = true; this.warnings.push(warning); };
    const value = readWorkspace(filename, refuseWrite);
    if (!value) {
      // No workspace yet: a new installation. The notice tells those who update what changed for them, so here it counts as seen.
      if (!this.readOnly) this.settings.rolePermissionsNoticeSeen = true;
      return;
    }
    try { this.load(value); }
    catch { refuseWrite(`工作区配置格式不受支持，本次启动不会写入：${filename}`); }
  }

  load(value) {
    const ids = new Set();
    const projects = value.projects.filter(p => {
      if (!p || typeof p.id !== 'string' || typeof p.path !== 'string' || ids.has(p.id)) return false;
      if (p.kind === 'ssh') { try { normalizeSSH({ ...p.ssh, path: p.path }); } catch { return false; } }
      else if (!path.isAbsolute(p.path)) return false;
      ids.add(p.id); return true;
    }).map(p => {
      const image = validPersistedProjectImage(p.image) ? p.image : '';
      const imageMode = PROJECT_IMAGE_MODES.has(p.imageMode) && (p.imageMode !== 'custom' || image) ? p.imageMode : null;
      return {
        id: p.id, name: String(p.name || path.basename(p.path)).slice(0, 120), path: p.path,
        kind: p.kind === 'ssh' ? 'ssh' : 'local',
        ...(image && imageMode !== 'number' ? { image } : {}),
        ...(imageMode ? { imageMode } : {}),
        ...(p.kind === 'ssh' ? { ssh: { host: p.ssh.host, configFile: p.ssh.configFile || null } } : {}),
        primaryTerminalClosed: p.primaryTerminalClosed === true,
        ...(Array.isArray(p.quotaAgents) ? { quotaAgents: [...new Set(p.quotaAgents.filter(hasFocusedQuota))] } : {}),
        restore: p.restore && typeof p.restore === 'object' ? cleanRestore(p.restore, p.kind) : null,
        terminals: Array.isArray(p.terminals)
          ? p.terminals.filter(item => item && /^[a-f\d-]{36}$/i.test(item.id || '')).map(item => ({
            id: item.id, restore: cleanRestore(item.restore, p.kind), ...(item.ownerShell === true ? { ownerShell: true } : {}),
          }))
          : [],
        unread: Number.isSafeInteger(p.unread) && p.unread > 0 ? p.unread : 0,
        lastCompletedAt: typeof p.lastCompletedAt === 'number' ? p.lastCompletedAt : null,
        completionArmed: p.completionArmed === true,
        seenEvents: Array.isArray(p.seenEvents) ? p.seenEvents.filter(x => typeof x === 'string').slice(-128) : [],
        // The order its terminals were dragged into, when they were (ids it no longer has are ignored).
        ...(Array.isArray(p.terminalOrder) ? { terminalOrder: p.terminalOrder.filter(id => typeof id === 'string' && /^[a-f\d-]{36}$/i.test(id)).slice(0, 64) } : {}),
        ...(p.positions && typeof p.positions === 'object' ? { positions: p.positions, ...(p.owedBefore === true && { owedBefore: true }) } : {}),
      };
    });
    const settings = cleanSettings(value.settings ?? {});
    const history = cleanHistory(value.history), sshHistory = cleanSSHHistory(value.sshHistory);
    const threadPermissions = cleanThreadPermissions(value.threadPermissions);
    const terminalIds = new Set(projects.map(project => project.id));
    let healed = false;
    for (const project of projects) {
      project.terminals = project.terminals.filter(item => { if (terminalIds.has(item.id)) return false; terminalIds.add(item.id); return true; });
      if (project.positions && !(project.positions = cleanPositions(project))) delete project.positions;
      if (this.promoteSoleSshTerminal(project)) healed = true;
      if (openAsConversation(project)) healed = true;
    }
    Object.assign(this, { projects, settings, history, sshHistory, threadPermissions });
    this.rolePermissionsNoticeTerminal = typeof value.rolePermissionsNoticeTerminal === 'string' ? value.rolePermissionsNoticeTerminal : null;
    if (healed) this.saveRestore();
  }

  // Terminal events report the outdated-CLI warning through this existing field.
  get warning() { return this.warnings.join(' ') || null; }
  set warning(message) {
    if (typeof message === 'string' && message && !this.warnings.includes(message)) this.warnings.push(message);
  }

  // Synchronous edits must not leak into a later save. Replace fields, including arrays, so their old values stay intact.
  // Session restore has its own retry and deliberately keeps the latest state in memory.
  #saveChanges(record, changes) {
    const previous = { ...record };
    Object.assign(record, changes);
    try { this.save(); }
    catch (error) {
      for (const key of Object.keys(changes)) {
        if (Object.hasOwn(previous, key)) record[key] = previous[key];
        else delete record[key];
      }
      throw error;
    }
  }

  #saveProjects(projects, recent) {
    const { projects: previous, history, sshHistory } = this;
    try {
      this.projects = projects;
      if (recent) this.remember(recent);
      this.save();
    } catch (error) {
      Object.assign(this, { projects: previous, history, sshHistory });
      throw error;
    }
  }

  // folder: its path, or what locate found of it. No project where the owner removed it after the folder was asked for.
  add(folder, name) {
    const { canonical, stat, savedStats, asked } = typeof folder === 'string' ? this.#locateNow(folder) : folder;
    if (!stat.isDirectory()) throw new Error('请选择项目文件夹。');
    const key = folderKey(canonical);
    const isSame = file => {
      const saved = savedStats.has(file) ? savedStats.get(file) : this.#found.get(file);
      return folderKey(file) === key || !!saved && saved.dev === stat.dev && saved.ino === stat.ino;
    };
    const existing = this.projects.find(p => p.kind !== 'ssh' && isSame(p.path));
    if (existing) return { project: existing, added: false };
    if (this.#removed.slice(asked).some(isSame)) return { project: null, added: false };
    const project = { id: randomUUID(), name: String(name || path.basename(canonical) || canonical).slice(0, 120), path: canonical, kind: 'local', primaryTerminalClosed: false, restore: { terminal: false, codex: false }, unread: 0, lastCompletedAt: null, completionArmed: false, seenEvents: [] };
    this.#saveProjects([...this.projects, project], project);
    if (process.platform === 'darwin') this.#found.set(canonical, stat);
    return { project, added: true };
  }

  // The folder as `add` compares it, for the window: a network folder can take a minute to answer, and main goes on meanwhile.
  // asked: how many projects had been removed as it was asked for.
  async locate(folder, asked = this.#removed.length) {
    let canonical, stat;
    try { canonical = await fs.promises.realpath(folder); stat = await fs.promises.stat(canonical); }
    catch (error) { throw folderFailure(folder, error); }
    const looks = this.#lookedAlike(asked).map(async file => [file, await fs.promises.stat(file).catch(() => null)]);
    return { canonical, stat, savedStats: new Map(await Promise.all(looks)), asked };
  }
  // locate for all the folders of one request, made as the owner makes it: they are looked at one after another.
  locator() {
    const asked = this.#removed.length;
    return folder => this.locate(folder, asked);
  }
  #locateNow(folder) {
    let canonical, stat;
    try { canonical = fs.realpathSync.native(folder); stat = fs.statSync(canonical); }
    catch (error) { throw folderFailure(folder, error); }
    const statOf = file => { try { return fs.statSync(file); } catch { return null; } };
    return { canonical, stat, savedStats: new Map(this.#lookedAlike().map(file => [file, statOf(file)])), asked: this.#removed.length };
  }
  // The saved folders, and those removed since, whose spelling alone does not tell whether they are the one being added: on macOS
  // a saved path can use both a different letter case and a system alias such as /var.
  #lookedAlike(asked = this.#removed.length) {
    return process.platform === 'darwin' ? [...this.projects.filter(p => p.kind !== 'ssh').map(p => p.path), ...this.#removed.slice(asked)] : [];
  }

  // Record a project as recently opened. Called when it is added and again when it is removed.
  remember(project, now = Date.now()) {
    if (project.kind === 'ssh') {
      const entry = { host: project.ssh.host, path: project.path, name: project.name, lastOpenedAt: now };
      this.sshHistory = [entry, ...this.sshHistory.filter(item => sshKey(item) !== sshKey(entry))].slice(0, HISTORY_LIMIT);
      return;
    }
    const key = folderKey(project.path);
    this.history = [{ path: project.path, name: project.name, lastOpenedAt: now }, ...this.history.filter(item => folderKey(item.path) !== key)].slice(0, HISTORY_LIMIT);
  }

  // Recent folders that are not open as a project right now.
  recentProjects() {
    const open = new Set(this.projects.filter(p => p.kind !== 'ssh').map(p => folderKey(p.path)));
    return this.history.filter(item => !open.has(folderKey(item.path)));
  }

  recentEntry(folder) { return typeof folder === 'string' ? this.history.find(item => folderKey(item.path) === folderKey(folder)) : undefined; }
  isRecent(folder) { return !!this.recentEntry(folder); }
  forget(folder) {
    if (typeof folder !== 'string') return;
    this.#saveChanges(this, { history: this.history.filter(item => folderKey(item.path) !== folderKey(folder)) });
  }
  clearHistory() { this.#saveChanges(this, { history: [] }); }
  // SSH connections once opened that are not open as a project right now.
  recentSSH() {
    const open = new Set(this.projects.filter(p => p.kind === 'ssh').map(p => sshKey({ host: p.ssh.host, path: p.path })));
    return this.sshHistory.filter(item => !open.has(sshKey(item)));
  }
  forgetSSH(host, folder) {
    const key = sshKey({ host, path: folder });
    this.#saveChanges(this, { sshHistory: this.sshHistory.filter(item => sshKey(item) !== key) });
  }
  clearSSHHistory() { this.#saveChanges(this, { sshHistory: [] }); }

  addSSH(input) {
    const connection = normalizeSSH(input);
    const existing = this.projects.find(p => p.kind === 'ssh' && p.ssh.host === connection.host && p.ssh.configFile === connection.configFile && remoteFolder(p.path) === connection.path);
    if (existing) return { project: existing, added: false };
    const base = path.posix.basename(connection.path);
    const project = { id: randomUUID(), name: String(input.name || (base === '~' ? connection.host : base) || connection.host).slice(0, 120), kind: 'ssh', path: connection.path, ssh: { host: connection.host, configFile: connection.configFile }, primaryTerminalClosed: false, restore: { terminal: false, codex: false }, unread: 0, lastCompletedAt: null, completionArmed: false, seenEvents: [] };
    this.#saveProjects([...this.projects, project], project);
    return { project, added: true };
  }

  setProjectImage(id, image, mode = image ? 'custom' : 'number') {
    const project = this.projects.find(item => item.id === id);
    if (!project) throw new Error('项目不存在。');
    if (!PROJECT_IMAGE_MODES.has(mode) || mode === 'number' && image !== '' || mode === 'custom' && !image) throw new Error('无效的项目图片模式。');
    if (image !== '' && !validProjectImage(image)) throw new Error('请选择有效的项目图片：WebP、PNG、JPEG 不超过 150 KB，静态 SVG 不超过 100 KB。');
    if ((project.image || '') === image && project.imageMode === mode) return;
    const previous = project.image, previousMode = project.imageMode;
    if (image) project.image = image;
    else delete project.image;
    project.imageMode = mode;
    try { this.save(); }
    catch (error) {
      if (previous) project.image = previous;
      else delete project.image;
      if (previousMode) project.imageMode = previousMode;
      else delete project.imageMode;
      throw error;
    }
  }

  setRestore(id, patch, turn) {
    const found = this.findTerminal(id);
    if (!found) return;
    const { project, record } = found;
    const next = { terminal: record.restore?.terminal === true, codex: record.restore?.codex === true, cwd: record.restore?.cwd || null, ...(record.restore?.threadId ? { threadId: record.restore.threadId } : {}), ...agentFields(record.restore) };
    if (typeof patch.terminal === 'boolean') next.terminal = patch.terminal;
    if (typeof patch.codex === 'boolean') next.codex = patch.codex;
    if (patch.cwd === null) next.cwd = null;
    if (typeof patch.cwd === 'string' && patch.cwd.length <= 4096 && !/[\0\r\n]/.test(patch.cwd) && (project.kind === 'ssh' ? patch.cwd.startsWith('/') : path.isAbsolute(patch.cwd))) next.cwd = patch.cwd;
    if (patch.threadId === null) delete next.threadId;
    else if (/^[a-f\d-]{36}$/i.test(patch.threadId || '')) next.threadId = patch.threadId;
    if (adapterOf(patch.agent)) {
      delete next.agent;
      delete next.interrupted;
      Object.assign(next, agentFields({ ...record.restore, agent: patch.agent }));
    }
    if (typeof patch.interrupted === 'boolean') { delete next.interrupted; Object.assign(next, agentFields({ interrupted: patch.interrupted })); }
    if (patch.nativeTransport === null) delete next.nativeTransport;
    else if (validTransport(next.agent, patch.nativeTransport)) next.nativeTransport = patch.nativeTransport;
    if (!validTransport(next.agent, next.nativeTransport)) delete next.nativeTransport;
    if (next.threadId !== record.restore?.threadId || next.agent !== record.restore?.agent) delete next.nativeModelOptions;
    const modelOptions = restoredOptions(next.agent, patch.nativeModelOptions);
    if (next.threadId && modelOptions) next.nativeModelOptions = modelOptions;
    const pendingLeadSwitch = Object.hasOwn(patch, 'pendingLeadSwitch') ? patch.pendingLeadSwitch : record.restore?.pendingLeadSwitch;
    const pending = pendingLeadSwitchOf({ ...next, pendingLeadSwitch }, project.kind);
    if (pending) next.pendingLeadSwitch = pending;
    const wasClosed = project.primaryTerminalClosed;
    if (record === project) {
      if (patch.terminal === true) project.primaryTerminalClosed = false;
      else if (patch.primaryClosed === true) project.primaryTerminalClosed = true;
    }
    const promoted = record === project && patch.primaryClosed === true && this.promoteSoleSshTerminal(project);
    const newQuotaAgent = next.threadId && hasFocusedQuota(next.agent) && !project.quotaAgents?.includes(next.agent);
    if (newQuotaAgent) (project.quotaAgents ??= []).push(next.agent);
    // A turn's activity can report the same thread with interrupted and nativeTransport in a different order.
    if (!promoted && !newQuotaAgent && wasClosed === project.primaryTerminalClosed && isDeepStrictEqual(next, record.restore)) return;
    record.restore = next;
    this.saveRestore(project, turn);
  }

  // null: the conversation has no choice of its own any more. A choice the disk does not take is tried again as the restore record is.
  keepThreadPermissions(thread, permissions) {
    if (!thread || (this.threadPermissions.get(thread) ?? null) === permissions) return;
    if (permissions) this.threadPermissions.set(thread, permissions);
    else this.threadPermissions.delete(thread);
    this.saveRestore();
  }

  saveRestore(project, turn) {
    try {
      // A failed joint write rolls back only completion. The turn handler still calls expectCompletion,
      // which then retries it, while the restore marker retains its own retry below.
      const changes = turn && completionChanges(project, true, turn);
      if (changes) this.#saveChanges(project, changes);
      else this.save();
    }
    catch (error) {
      if (this.restoreRetry) return;
      this.restoreDirty = true;
      this.report(error);
      this.restoreRetry = setTimeout(() => {
        this.restoreRetry = null;
        this.flushRestore();
      }, 500);
      this.restoreRetry.unref?.();
    }
  }

  findTerminal(id) {
    for (const project of this.projects) {
      if (project.id === id) return { project, record: project };
      const record = project.terminals?.find(item => item.id === id);
      if (record) return { project, record };
    }
    return null;
  }

  addTerminal(projectId, { ownerShell } = {}) {
    const project = this.projects.find(item => item.id === projectId);
    if (!project) throw new Error('项目不存在。');
    if (!ownerShell && positionPanes(project)) throw new Error('这个项目已经有研究员和工程经理两个对话，不能再开一个。');
    const terminal = { id: randomUUID(), restore: { terminal: true, codex: false, cwd: project.path }, ...(ownerShell === true ? { ownerShell: true } : {}) };
    this.#saveChanges(project, { terminals: [...(project.terminals || []), terminal] });
    return terminal.id;
  }

  // The conversation in managerId becomes the Engineering Manager and a new pane the Researcher, in one write: an app that ends at any moment has one
  // lead or both positions. The new pane keeps no conversation, so whatever opens it starts one. An alert the lead still owed is not the manager's to
  // give: owedBefore keeps it until the Researcher relays the end of that work (tellBefore) or the positions are joined.
  splitPositions(projectId, managerId, agent) {
    const project = this.projects.find(item => item.id === projectId), researcher = randomUUID();
    const pane = { id: researcher, restore: cleanRestore({ terminal: true, codex: true, agent, cwd: project.path }, project.kind) };
    this.#saveChanges(project, { terminals: [...(project.terminals || []), pane], positions: { researcher, manager: managerId }, completionArmed: false,
      ...(project.completionArmed && { owedBefore: true }),
      ...(managerId === project.id && { primaryTerminalClosed: false }) });
    return researcher;
  }

  // One lead again: the Researcher's pane goes with its position. owed: the lead takes over the alert for work of the owner's that is still open.
  joinPositions(projectId, { owed = false } = {}) {
    const project = this.projects.find(item => item.id === projectId), { researcher } = project.positions;
    this.#saveChanges(project, { terminals: project.terminals.filter(item => item.id !== researcher), positions: undefined, owedBefore: undefined, completionArmed: owed });
  }

  // The end of the work from before the split is relayed: its alert is due now, once. False when none was owed.
  tellBefore(projectId) {
    const project = this.projects.find(item => item.id === projectId);
    if (!project?.owedBefore) return false;
    this.#saveChanges(project, { owedBefore: undefined, completionArmed: true });
    return true;
  }

  // The original pane lives on the project itself. Until it closes, one extra record means two panes.
  // Keep the running terminal and its restore record in place. The caller saves the change with its own update.
  // Local projects too; the name is the one features/ssh/view.cjs calls.
  promoteSoleSshTerminal(project) {
    if (!project.primaryTerminalClosed || project.terminals?.length !== 1) return false;
    const [record] = project.terminals;
    if (!record.ownerShell) return false;
    delete record.ownerShell;
    return true;
  }

  removeTerminal(id) {
    const found = this.findTerminal(id);
    if (!found) return;
    if (found.project.id === id) this.setRestore(id, { terminal: false, codex: false, threadId: null, primaryClosed: true });
    else {
      const { project } = found, previous = project.terminals;
      project.terminals = previous.filter(item => item.id !== id);
      const promoted = this.promoteSoleSshTerminal(project);
      try { this.save(); }
      catch (error) {
        if (promoted) project.terminals[0].ownerShell = true;
        project.terminals = previous;
        throw error;
      }
    }
  }

  setTerminalOrder(projectId, ids) {
    const project = this.projects.find(item => item.id === projectId);
    if (!project) throw new Error('项目不存在。');
    this.#saveChanges(project, { terminalOrder: [...ids] });
  }

  reorderProjects(ids) {
    const records = new Map(this.projects.map(project => [project.id, project]));
    if (!Array.isArray(ids) || ids.length !== this.projects.length || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !records.has(id))) throw new Error('项目列表已变化，请重新拖动排序。');
    this.#saveProjects(ids.map(id => records.get(id)));
  }

  expectCompletion(id, expected = true, options) {
    const project = this.projects.find(p => p.id === id);
    if (!project) return;
    const changes = completionChanges(project, expected, options);
    if (changes) this.#saveChanges(project, changes);
  }

  complete(id, eventId, now = Date.now()) {
    const project = this.projects.find(p => p.id === id);
    if (!project || typeof eventId !== 'string' || !eventId || eventId.length > 256 || project.seenEvents.includes(eventId)) return false;
    const seenEvents = [...project.seenEvents, eventId].slice(-128);
    // Background callbacks can use a different thread/turn ID without any new
    // instruction. Remember those IDs too, but grant only one alert per input.
    if (!project.completionArmed) { this.#saveChanges(project, { seenEvents }); return false; }
    this.#saveChanges(project, { seenEvents, completionArmed: false, unread: project.unread + 1, lastCompletedAt: now });
    return true;
  }

  acknowledge(id) {
    // Viewing a project already read writes nothing: each save rewrites the whole workspace, project pictures included.
    const project = this.projects.find(p => p.id === id);
    if (!project?.unread) return false;
    this.#saveChanges(project, { unread: 0 });
    return true;
  }

  remove(id) {
    const project = this.projects.find(p => p.id === id);
    this.#saveProjects(this.projects.filter(p => p.id !== id), project);
    if (project?.kind === 'local') this.#removed.push(project.path);
  }
  updateSettings(patch) {
    const settings = cleanSettings({ ...this.settings, ...patch, rolePermissionsNoticeSeen: this.settings.rolePermissionsNoticeSeen });
    this.#saveChanges(this, { settings });
  }
  get pendingRolePermissionsNotice() {
    const terminalId = this.rolePermissionsNoticeTerminal;
    const found = !this.settings.rolePermissionsNoticeSeen && terminalId && this.findTerminal(terminalId);
    if (!found || found.record === found.project && found.project.primaryTerminalClosed && found.project.terminals?.length) return null;
    return { projectId: found.project.id, terminalId };
  }
  queueRolePermissionsNotice(terminalId) {
    if (this.settings.rolePermissionsNoticeSeen || this.pendingRolePermissionsNotice) return;
    const previous = this.rolePermissionsNoticeTerminal;
    this.rolePermissionsNoticeTerminal = terminalId;
    try { this.save(); }
    catch (error) { this.rolePermissionsNoticeTerminal = previous; throw error; }
  }
  acknowledgeRolePermissionsNotice(terminalId) {
    const pending = this.pendingRolePermissionsNotice;
    if (!pending || pending.terminalId !== terminalId) return;
    const settings = this.settings;
    this.settings = { ...settings, rolePermissionsNoticeSeen: true };
    try { this.save(); }
    catch (error) { this.settings = settings; throw error; }
    this.rolePermissionsNoticeTerminal = null;
  }
  save() {
    if (this.readOnly) return;
    const { projects, settings, history, sshHistory, threadPermissions } = this;
    const data = { version: WORKSPACE_VERSION, projects, settings, history, sshHistory,
      ...(threadPermissions.size && { threadPermissions: Object.fromEntries(threadPermissions) }),
      ...(this.pendingRolePermissionsNotice && { rolePermissionsNoticeTerminal: this.rolePermissionsNoticeTerminal }) };
    writeFileAtomic(this.filename, JSON.stringify(data, null, 2), undefined, { flush: true });
    this.restoreDirty = false;
    clearTimeout(this.restoreRetry);
    this.restoreRetry = null;
  }

  flushRestore() {
    if (!this.restoreDirty) return;
    try { this.save(); } catch (error) { this.report(error); }
  }
}

module.exports = { WorkspaceStore, cleanSettings, CODEX_PERMISSIONS, VOICE_HOTWORDS_MAX, VOICE_GPU_MODES, VOICE_CORRECTORS };
